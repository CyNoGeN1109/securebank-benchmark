/**
 * Notification rendering and payload hygiene.
 *
 * Outbox payloads are written by many modules. Two rules keep them from becoming a leak:
 *  1. In-app payloads returned to the browser are passed through {@link sanitizeInboxPayload},
 *     a strict allow-shape filter (flat scalars only, secret-looking keys dropped, bounded).
 *  2. Email/SMS rendering only interpolates scalar values, escapes nothing into markup (plain
 *     text only), and caps lengths. Rendered content is never logged.
 */

const SECRET_KEY_RE = /(token|secret|password|passcode|otp|code|pin|pan|cvv|cvc|ssn|tax|dob|birth|account_?number|routing|iban|key|session|cookie|csrf)/i;
const MAX_KEYS = 20;
const MAX_STRING = 300;

export type InboxPayload = Record<string, string | number | boolean | null>;

/** Flat, bounded, secret-free projection of an outbox payload for display in the inbox. */
export function sanitizeInboxPayload(payload: unknown): InboxPayload {
  const out: InboxPayload = Object.create(null) as InboxPayload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return { ...out };
  let n = 0;
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (n >= MAX_KEYS) break;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) || SECRET_KEY_RE.test(k)) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string') out[k] = v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
    else continue;
    n += 1;
  }
  return { ...out };
}

interface TemplateDef {
  subject: string;
  /** Plain-text body with {placeholders} resolved from scalar payload fields. */
  body: string;
}

/** Known templates. Unknown ones fall back to a generic, content-free notice. */
const TEMPLATES: Record<string, TemplateDef> = {
  'kyc.submitted': {
    subject: 'We received your identity verification',
    body: 'Thanks. Your identity verification has been submitted and is being reviewed. We will let you know once a decision is made.',
  },
  'kyc.approved': {
    subject: 'Your identity has been verified',
    body: 'Good news: your identity verification was approved. All account features are now available.',
  },
  'kyc.rejected': {
    subject: 'Action needed on your identity verification',
    body: 'We could not verify your identity with the information provided. Please sign in to see what is needed and resubmit.',
  },
  'support.reply': {
    subject: 'New reply on support ticket {reference}',
    body: 'Our support team replied to your ticket {reference}. Sign in to SecureBank to read it.',
  },
  'support.created': {
    subject: 'Support ticket {reference} opened',
    body: 'We received your request and opened ticket {reference}. Sign in to SecureBank to follow up.',
  },
  'support.closed': {
    subject: 'Support ticket {reference} closed',
    body: 'Your support ticket {reference} has been closed.',
  },
};

const GENERIC: TemplateDef = {
  subject: 'You have a new message from SecureBank',
  body: 'You have a new message from SecureBank. Please sign in to your account to view it. We will never ask for your password or codes by email or text.',
};

function interpolate(text: string, payload: InboxPayload): string {
  return text.replace(/\{([A-Za-z][A-Za-z0-9_]{0,40})\}/g, (_m, key: string) => {
    const v = Object.prototype.hasOwnProperty.call(payload, key) ? payload[key] : undefined;
    return v === undefined || v === null ? '' : String(v).replace(/[\r\n]+/g, ' ').slice(0, 64);
  });
}

export interface Rendered {
  subject: string;
  text: string;
  known: boolean;
}

/** Render a template for email/SMS. Only scalars from the sanitized payload are interpolated. */
export function render(template: string, payload: unknown, channel: 'email' | 'sms'): Rendered {
  const def = Object.prototype.hasOwnProperty.call(TEMPLATES, template) ? TEMPLATES[template] : undefined;
  const safe = sanitizeInboxPayload(payload);
  const chosen = def ?? GENERIC;
  const subject = interpolate(chosen.subject, safe).slice(0, 150);
  let text = interpolate(chosen.body, safe);
  if (channel === 'sms') text = `SecureBank: ${text}`.slice(0, 480);
  return { subject, text, known: def !== undefined };
}

export function isKnownTemplate(template: string): boolean {
  return Object.prototype.hasOwnProperty.call(TEMPLATES, template);
}
