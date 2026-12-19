import { withTransaction } from '../../../core/db.js';
import { logger } from '../../../core/logger.js';
import type { Job } from '../../../core/module.js';
import { LIMITS } from '../shared/limits.js';
import * as repo from './repo.js';
import { render } from './templates.js';
import { notificationTransport, type NotificationTransport } from './transport.js';

/**
 * Background job: drain email/sms rows from notification_outbox through the configured
 * transport.
 *
 * - Recipients come from the users table (verified email / phone of the owner), never from
 *   the payload, so a payload cannot redirect a message to an attacker-chosen address.
 * - Closed accounts are suppressed. Users without a phone get SMS marked as a permanent
 *   failure. Transient provider errors are retried with exponential backoff up to
 *   LIMITS.notifications.maxDeliveryAttempts.
 * - Logging is restricted to ids, channel, template name and outcome. Payloads, rendered
 *   content and recipients are never logged.
 */

export interface DrainSummary {
  claimed: number;
  sent: number;
  failed: number;
  suppressed: number;
}

export async function drainOutbox(transport: NotificationTransport = notificationTransport()): Promise<DrainSummary> {
  const summary: DrainSummary = { claimed: 0, sent: 0, failed: 0, suppressed: 0 };
  const { drainBatchSize, maxDeliveryAttempts, maxDeliveryAgeHours } = LIMITS.notifications;

  await withTransaction(
    async (client) => {
      const batch = await repo.claimPending(client, {
        batchSize: drainBatchSize,
        maxAttempts: maxDeliveryAttempts,
        maxAgeHours: maxDeliveryAgeHours,
      });
      summary.claimed = batch.length;

      for (const row of batch) {
        if (row.user_status === 'closed') {
          await repo.recordAttempt(client, row, transport.name, 'suppressed', { errorCode: 'ACCOUNT_CLOSED', maxAttempts: maxDeliveryAttempts });
          summary.suppressed += 1;
          continue;
        }
        const to = row.channel === 'email' ? row.email : row.phone;
        if (!to) {
          await repo.recordAttempt(client, row, transport.name, 'permanent_failure', { errorCode: 'NO_RECIPIENT', maxAttempts: maxDeliveryAttempts });
          summary.failed += 1;
          continue;
        }
        const rendered = render(row.template, row.payload, row.channel);
        let result;
        try {
          result = await transport.send({
            channel: row.channel,
            to,
            template: row.template,
            subject: rendered.subject,
            text: rendered.text,
            idempotencyKey: `outbox-${row.id}`,
          });
        } catch {
          // Provider adapters must not throw, but if one does we treat it as transient and do not
          // log the error object (it might embed the request).
          result = { ok: false as const, retryable: true, errorCode: 'TRANSPORT_EXCEPTION' };
        }
        if (result.ok) {
          await repo.recordAttempt(client, row, transport.name, 'sent', { providerMessageId: result.providerMessageId, maxAttempts: maxDeliveryAttempts });
          summary.sent += 1;
        } else {
          const exhausted = row.attempts + 1 >= maxDeliveryAttempts;
          const outcome = result.retryable && !exhausted ? 'retryable_failure' : 'permanent_failure';
          const errorCode = /^[A-Z_]{1,40}$/.test(result.errorCode) ? result.errorCode : 'PROVIDER_ERROR';
          await repo.recordAttempt(client, row, transport.name, outcome, { errorCode, maxAttempts: maxDeliveryAttempts });
          summary.failed += 1;
        }
        logger.info(
          { outboxId: row.id, channel: row.channel, template: row.template, outcome: result.ok ? 'sent' : 'failed' },
          'notification delivery attempt',
        );
      }
    },
    { isolation: 'READ COMMITTED', retries: 2 },
  );

  if (summary.claimed > 0) logger.info({ ...summary }, 'notification outbox drained');
  return summary;
}

export const outboxDrainJob: Job = {
  name: 'kyc.notification-outbox-drain',
  intervalMs: 15_000,
  run: async () => {
    await drainOutbox();
  },
};
