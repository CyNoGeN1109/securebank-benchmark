import crypto from 'node:crypto';

/**
 * Outbound notification transport abstraction.
 *
 * Production deployments plug in an email/SMS provider adapter; this codebase ships a
 * simulated provider that accepts messages without network I/O (there are deliberately no
 * outbound URLs configurable from data, so no SSRF surface). Adapters MUST NOT log message
 * bodies or recipients.
 */
export interface OutboundMessage {
  channel: 'email' | 'sms';
  /** Verified address of the account owner, read from the users table (never from payload). */
  to: string;
  template: string;
  subject: string;
  text: string;
  /** Stable id for provider-side de-duplication of retried sends. */
  idempotencyKey: string;
}

export type SendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; retryable: boolean; errorCode: string };

export interface NotificationTransport {
  readonly name: string;
  send(message: OutboundMessage): Promise<SendResult>;
}

/**
 * Simulated provider: validates the message shape the way a real provider would and returns a
 * synthetic message id. Retains only counters, never message content.
 */
export class SimulatedTransport implements NotificationTransport {
  readonly name = 'simulated';
  private readonly counters = { email: 0, sms: 0, rejected: 0 };

  async send(message: OutboundMessage): Promise<SendResult> {
    if (message.channel === 'email' && !/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(message.to)) {
      this.counters.rejected += 1;
      return { ok: false, retryable: false, errorCode: 'INVALID_RECIPIENT' };
    }
    if (message.channel === 'sms' && !/^\+?[1-9]\d{6,14}$/.test(message.to.replace(/[\s()-]/g, ''))) {
      this.counters.rejected += 1;
      return { ok: false, retryable: false, errorCode: 'INVALID_RECIPIENT' };
    }
    if (message.channel === 'sms' && message.text.length > 480) {
      this.counters.rejected += 1;
      return { ok: false, retryable: false, errorCode: 'MESSAGE_TOO_LONG' };
    }
    this.counters[message.channel] += 1;
    return { ok: true, providerMessageId: `sim_${crypto.randomUUID()}` };
  }

  stats(): Readonly<{ email: number; sms: number; rejected: number }> {
    return { ...this.counters };
  }
}

let transport: NotificationTransport = new SimulatedTransport();

export function notificationTransport(): NotificationTransport {
  return transport;
}

/** Swap the transport (wiring a real provider at boot, or a fake in tests). Returns the previous one. */
export function setNotificationTransport(t: NotificationTransport): NotificationTransport {
  const prev = transport;
  transport = t;
  return prev;
}
