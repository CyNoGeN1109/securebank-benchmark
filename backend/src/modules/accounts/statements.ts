/**
 * Monthly statements: generation job, listing, metadata and file export (CSV / PDF).
 *
 * Integrity model: when a statement is issued, the module records its summary figures and a
 * SHA-256 over the canonical content (header figures + every line). Files are re-rendered from
 * the immutable ledger on download, and the digest is recomputed and compared before a single
 * byte is served. A mismatch means the ledger or the statement row was altered after issue; the
 * download is refused and a high-severity audit event is written.
 *
 * Timing: a month is only statemented once it has been over for {@link STATEMENT_SETTLE_GRACE_MS},
 * so that transactions which began just before midnight (their `created_at` is the transaction
 * start time) have committed before the period is sealed.
 *
 * @module accounts/statements
 */
import { audit, type AuditEvent } from '../../core/audit.js';
import { sha256Hex } from '../../core/crypto.js';
import { withTransaction } from '../../core/db.js';
import { AppError, notFound } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { notify } from '../../core/notify.js';
import type { Currency } from '../../core/money.js';
import { lastFour, maskAccountNumber } from './accountNumber.js';
import {
  AUDIT,
  NOTIFY,
  STATEMENT_JOB_BATCH,
  STATEMENT_JOB_MAX_MONTHS_PER_ACCOUNT,
  STATEMENT_MAX_LINES,
} from './constants.js';
import { renderStatementCsv } from './csv.js';
import { cursorBinding, decodeCursor, encodeCursor, keyValidators } from './cursor.js';
import { addDays, addMonths, monthDisplayName, monthsInRange, startOfUtcMonth, toIsoDate } from './dates.js';
import { renderStatementPdf } from './pdf.js';
import { toStatementView } from './presenters.js';
import * as repo from './repo.js';
import type { StatementFormat, StatementsQuery } from './schemas.js';
import { requireOwnedAccount, type Actor } from './service.js';
import * as srepo from './statementsRepo.js';
import type { Page, StatementLine, StatementModel, StatementView } from './types.js';

/** Hours after month end before a month is considered settled and can be statemented. */
export const STATEMENT_SETTLE_GRACE_MS = 6 * 3600 * 1000;

const STMT_CURSOR_NS = 'stmt';

function auditEvent(actor: Actor, ev: Omit<AuditEvent, 'actorId' | 'actorRole' | 'ip'>): AuditEvent {
  return { ...ev, actorId: actor.userId, actorRole: actor.role, ip: actor.ip };
}

// ---------------------------------------------------------------------------------------------
// Content computation
// ---------------------------------------------------------------------------------------------

/** Figures and lines of one account-month, computed from the ledger. */
export interface ComputedStatement {
  openingMinor: bigint;
  closingMinor: bigint;
  creditsMinor: bigint;
  debitsMinor: bigint;
  lines: StatementLine[];
  /** Ledger high-water mark (highest entry id considered). */
  highWater: string;
  sha256: string;
}

/**
 * Canonical digest of a statement's content. Field order is fixed; bigints are rendered as
 * decimal strings so the digest is stable across runtimes.
 */
export function statementDigest(
  header: { accountId: string; periodStart: string; periodEnd: string; currency: string },
  c: Omit<ComputedStatement, 'sha256' | 'highWater'>,
): string {
  const canonical = JSON.stringify([
    'securebank-statement-v1',
    header.accountId,
    header.periodStart,
    header.periodEnd,
    header.currency,
    c.openingMinor.toString(),
    c.closingMinor.toString(),
    c.creditsMinor.toString(),
    c.debitsMinor.toString(),
    c.lines.map((l) => [l.entryId, l.transactionId, l.postedAt, l.kind, l.description, l.amountMinor.toString(),
      l.balanceAfterMinor.toString()]),
  ]);
  return sha256Hex(canonical);
}

/**
 * Compute a statement for `[periodStart, periodEnd)` from the ledger.
 *
 * Opening balance is the SUM of all entries before the period (not a `balance_after` lookup) so
 * that it is independent of commit ordering; running balances are then applied in entry-id
 * order, which is the order in which `ledger.post` applied them under row locks.
 *
 * Both the opening balance and the lines are bounded by a ledger high-water mark. At issue time
 * it is measured (`highWater` undefined); when re-deriving an issued statement the stored mark is
 * passed so the content is reproduced exactly.
 */
export async function computeStatement(
  client: import('../../core/db.js').Queryable,
  accountId: string,
  currency: string,
  periodStart: string,
  periodEnd: string,
  highWater?: string | null,
): Promise<ComputedStatement> {
  const startIso = `${periodStart}T00:00:00.000Z`;
  const endIso = `${periodEnd}T00:00:00.000Z`;
  const mark = highWater ?? (await srepo.ledgerHighWater(client, accountId, endIso));
  const opening = await srepo.balanceBefore(client, accountId, startIso, mark);
  const rows = await srepo.periodEntries(client, accountId, startIso, endIso, STATEMENT_MAX_LINES + 1, mark);
  if (rows.length > STATEMENT_MAX_LINES) {
    throw new AppError(422, 'STATEMENT_TOO_LARGE', 'Statement is too large to render; please contact support');
  }
  let running = opening;
  let credits = 0n;
  let debits = 0n;
  const lines: StatementLine[] = rows.map((r) => {
    const amount = BigInt(r.amount_minor);
    running += amount;
    if (amount > 0n) credits += amount;
    else debits += -amount;
    return {
      entryId: r.entry_id,
      transactionId: r.transaction_id,
      postedAt: r.created_key,
      kind: r.kind,
      description: r.description,
      amountMinor: amount,
      balanceAfterMinor: running,
    };
  });
  const base = { openingMinor: opening, closingMinor: running, creditsMinor: credits, debitsMinor: debits, lines };
  return {
    ...base,
    highWater: mark,
    sha256: statementDigest({ accountId, periodStart, periodEnd, currency }, base),
  };
}

// ---------------------------------------------------------------------------------------------
// Generation job
// ---------------------------------------------------------------------------------------------

/** Summary of one generation run. */
export interface StatementJobResult {
  accountsScanned: number;
  statementsCreated: number;
  failures: number;
}

/**
 * Generate all due monthly statements. Idempotent: the `(account_id, period_start)` unique
 * constraint plus `ON CONFLICT DO NOTHING` make concurrent or repeated runs harmless.
 *
 * @param opts.asOf clock override (tests / backfills); defaults to now
 */
export async function generateDueStatements(opts: { asOf?: Date; maxAccounts?: number } = {}): Promise<StatementJobResult> {
  const asOf = opts.asOf ?? new Date();
  const cutoff = startOfUtcMonth(new Date(asOf.getTime() - STATEMENT_SETTLE_GRACE_MS));
  const cutoffIso = toIsoDate(cutoff);
  const maxAccounts = opts.maxAccounts ?? STATEMENT_JOB_BATCH * 10;
  const result: StatementJobResult = { accountsScanned: 0, statementsCreated: 0, failures: 0 };

  let afterId: string | null = null;
  while (result.accountsScanned < maxAccounts) {
    const batch = await srepo.statementCandidates(cutoffIso, afterId, STATEMENT_JOB_BATCH);
    if (batch.length === 0) break;
    for (const acct of batch) {
      result.accountsScanned++;
      try {
        result.statementsCreated += await generateForAccount(acct, cutoff);
      } catch (err) {
        result.failures++;
        logger.error({ err, accountId: acct.id }, 'statement generation failed for account');
      }
    }
    afterId = batch[batch.length - 1]!.id;
  }

  if (result.statementsCreated > 0 || result.failures > 0) {
    await audit({
      action: AUDIT.statementsGenerated,
      targetType: 'job',
      targetId: 'accounts.statements',
      metadata: { cutoff: cutoffIso, ...result },
    });
  }
  return result;
}

async function generateForAccount(acct: srepo.StatementCandidateRow, cutoff: Date): Promise<number> {
  const firstMonth = acct.last_period
    ? addMonths(new Date(`${acct.last_period}T00:00:00Z`), 1)
    : startOfUtcMonth(new Date(acct.created_at));
  const endExclusive = acct.closed_at
    ? minDate(cutoff, addMonths(startOfUtcMonth(new Date(acct.closed_at)), 1))
    : cutoff;
  const months = monthsInRange(firstMonth, endExclusive, STATEMENT_JOB_MAX_MONTHS_PER_ACCOUNT);
  let created = 0;
  for (const month of months) {
    const periodStart = toIsoDate(month);
    const periodEnd = toIsoDate(addMonths(month, 1));
    const id = await withTransaction(
      async (client) => {
        const c = await computeStatement(client, acct.id, acct.currency, periodStart, periodEnd);
        const inserted = await srepo.insertStatement(client, {
          accountId: acct.id,
          periodStart,
          periodEnd,
          currency: acct.currency,
          openingMinor: c.openingMinor,
          closingMinor: c.closingMinor,
          creditsMinor: c.creditsMinor,
          debitsMinor: c.debitsMinor,
          entryCount: c.lines.length,
          lastEntryId: c.highWater,
          contentSha256: c.sha256,
        });
        if (inserted) {
          await notify(acct.owner_id, NOTIFY.statementReady, { accountId: acct.id, period: periodStart.slice(0, 7) },
            'inapp', client);
        }
        return inserted;
      },
      { isolation: 'REPEATABLE READ' },
    );
    if (id) created++;
  }
  return created;
}

function minDate(a: Date, b: Date): Date {
  return a < b ? a : b;
}

// ---------------------------------------------------------------------------------------------
// Customer-facing reads
// ---------------------------------------------------------------------------------------------

/** List statements of one of the actor's accounts, newest first, keyset paginated. */
export async function listAccountStatements(
  actor: Actor,
  accountId: string,
  q: StatementsQuery,
): Promise<Page<StatementView>> {
  await requireOwnedAccount(actor, accountId);
  const binding = cursorBinding([actor.userId, accountId, q.year ?? null]);
  let beforePeriod: string | undefined;
  if (q.cursor) {
    [beforePeriod] = decodeCursor(q.cursor, { namespace: STMT_CURSOR_NS, sort: 'period_desc', binding }, [
      keyValidators.isoDate,
    ]) as [string];
  }
  const rows = await srepo.listStatements(accountId, { year: q.year, beforePeriod, limit: q.limit + 1 });
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toStatementView),
    nextCursor: hasMore && last ? encodeCursor(STMT_CURSOR_NS, 'period_desc', [last.period_start], binding) : null,
  };
}

/** Statement metadata, if the statement's account belongs to the actor. */
export async function getStatement(actor: Actor, statementId: string): Promise<StatementView> {
  const row = await srepo.findStatementForOwner(statementId, actor.userId);
  if (!row) throw notFound('Statement not found');
  return toStatementView(row);
}

/** A rendered statement file ready to stream. */
export interface StatementFile {
  filename: string;
  contentType: string;
  body: Buffer;
}

/**
 * Render a statement file for download.
 *
 * Ownership is enforced by the statement lookup joining through `accounts.owner_id`. The content
 * is recomputed from the ledger (bounded by the high-water mark recorded at issue) and verified
 * against the stored digest before rendering. The filename is built exclusively from
 * server-side values.
 */
export async function downloadStatement(
  actor: Actor,
  statementId: string,
  format: StatementFormat,
): Promise<StatementFile> {
  const row = await srepo.findStatementForOwner(statementId, actor.userId);
  if (!row) throw notFound('Statement not found');

  const model = await withTransaction(
    async (client) => {
      const c = await computeStatement(client, row.account_id, row.currency, row.period_start, row.period_end,
        row.last_entry_id);
      if (c.sha256 !== row.content_sha256) {
        await audit(
          auditEvent(actor, {
            action: AUDIT.statementIntegrityFailure,
            targetType: 'statement',
            targetId: statementId,
            metadata: { accountId: row.account_id, period: row.period_start },
          }),
        );
        throw new AppError(409, 'STATEMENT_UNAVAILABLE', 'Statement is temporarily unavailable; please contact support');
      }
      await audit(
        auditEvent(actor, {
          action: AUDIT.statementDownloaded,
          targetType: 'statement',
          targetId: statementId,
          metadata: { accountId: row.account_id, period: row.period_start.slice(0, 7), format },
        }),
        client,
      );
      const holder = await repo.holderName(actor.userId, client);
      const periodStartDate = new Date(`${row.period_start}T00:00:00Z`);
      const built: StatementModel = {
        statementId: row.id,
        accountId: row.account_id,
        accountType: row.account_type,
        accountNumberMasked: maskAccountNumber(row.account_number),
        accountHolderName: holder,
        currency: row.currency as Currency,
        periodStart: row.period_start,
        periodEndInclusive: toIsoDate(addDays(new Date(`${row.period_end}T00:00:00Z`), -1)),
        periodLabel: monthDisplayName(periodStartDate),
        openingBalanceMinor: c.openingMinor,
        closingBalanceMinor: c.closingMinor,
        totalCreditsMinor: c.creditsMinor,
        totalDebitsMinor: c.debitsMinor,
        generatedAt: new Date(row.generated_at).toISOString(),
        lines: c.lines,
      };
      return built;
    },
    { isolation: 'REPEATABLE READ' },
  );

  const base = `securebank-statement-${lastFour(row.account_number)}-${row.period_start.slice(0, 7)}`;
  if (format === 'csv') {
    return { filename: `${base}.csv`, contentType: 'text/csv; charset=utf-8', body: renderStatementCsv(model) };
  }
  return { filename: `${base}.pdf`, contentType: 'application/pdf', body: renderStatementPdf(model) };
}
