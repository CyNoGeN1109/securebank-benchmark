import type { Request } from 'express';
import { withTransaction } from '../../../core/db.js';
import { conflict, notFound, unprocessable } from '../../../core/errors.js';
import { notify } from '../../../core/notify.js';
import { accessReasonOf } from '../accessReason.js';
import { auditAdmin } from '../auditTrail.js';
import { presentAccount, presentEntry, presentStatusEvent, type AccountDto } from '../presenters.js';
import { actorOf, assertCanActOn, hasPermission, type Actor } from '../rbac.js';
import * as accountsRepo from '../repo/accounts.repo.js';
import { lockActor } from './actorGuard.js';

/**
 * Back-office account operations: detail view and compliance freezes.
 *
 * A frozen account can still receive credits but cannot be debited (enforced centrally by
 * core/ledger.post), which is the standard posture for an account under investigation.
 *
 * Staff may only act on accounts whose owner ranks strictly below them and which they do not
 * own themselves. Internal (bank) accounts are never freezable through this API and are only
 * visible to holders of `reports:ledger`.
 */

function assertVisible(actor: Actor, a: accountsRepo.AccountWithOwnerRow): void {
  if (a.type === 'internal' && !hasPermission(actor.role, 'reports:ledger')) throw notFound();
}

export async function getAccount(req: Request, accountId: string) {
  const actor = actorOf(req);
  const account = await accountsRepo.findAccountWithOwner(accountId);
  if (!account) throw notFound();
  assertVisible(actor, account);
  const [entries, events] = await Promise.all([
    accountsRepo.recentEntries(account.id, 20),
    accountsRepo.listStatusEvents(account.id, 50),
  ]);
  await auditAdmin(req, {
    action: 'account.view',
    targetType: 'account',
    targetId: account.id,
    metadata: { ownerId: account.owner_id },
  });
  return {
    account: { ...presentAccount(account), ownerId: account.owner_id },
    recentEntries: entries.map(presentEntry),
    statusHistory: events.map(presentStatusEvent),
  };
}

type FreezeAction = 'freeze' | 'unfreeze';

async function changeFreezeState(req: Request, accountId: string, action: FreezeAction): Promise<AccountDto> {
  const actor = actorOf(req);
  const reason = accessReasonOf(req);
  const from = action === 'freeze' ? 'active' : 'frozen';
  const to = action === 'freeze' ? 'frozen' : 'active';
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'accounts:freeze');
    const account = await accountsRepo.lockAccountWithOwner(client, accountId);
    if (!account) throw notFound();
    if (account.type === 'internal' || account.owner_id === null || account.owner_role === null) {
      // Internal accounts are not addressable through this endpoint.
      throw notFound();
    }
    assertCanActOn(current, { id: account.owner_id, role: account.owner_role });
    if (account.status === 'closed') throw unprocessable('Account is closed', 'ACCOUNT_CLOSED');
    if (account.status !== from) {
      throw conflict(action === 'freeze' ? 'Account is already frozen' : 'Account is not frozen');
    }
    if (!(await accountsRepo.updateAccountStatus(client, account.id, from, to))) {
      throw conflict('Account status changed concurrently');
    }
    await accountsRepo.insertStatusEvent(client, {
      account_id: account.id,
      action,
      from_status: from,
      to_status: to,
      actor_id: current.id,
      actor_role: current.role,
      reason,
    });
    await notify(
      account.owner_id,
      action === 'freeze' ? 'account_frozen' : 'account_unfrozen',
      { accountId: account.id, accountNumberLast4: account.account_number.slice(-4) },
      'email',
      client,
    );
    await auditAdmin(
      req,
      {
        action: `account.${action}`,
        targetType: 'account',
        targetId: account.id,
        metadata: { ownerId: account.owner_id, fromStatus: from, toStatus: to },
      },
      client,
    );
    return presentAccount({ ...account, status: to });
  });
}

export const freezeAccount = (req: Request, accountId: string) => changeFreezeState(req, accountId, 'freeze');
export const unfreezeAccount = (req: Request, accountId: string) => changeFreezeState(req, accountId, 'unfreeze');
