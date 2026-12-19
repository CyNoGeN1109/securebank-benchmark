/**
 * Notification rendering. The API returns `{ template, data }` (data is a flat, server-sanitized
 * map of scalars), never pre-rendered HTML or URLs. Titles come from a client-side allow-list of
 * known templates; data values are only ever shown as text, and links are derived from typed
 * UUID fields through the route allow-list (lib/routes), never from a server-supplied string.
 */
import type { Notification, NotificationData } from '../api/types';
import { linkForTarget, paths } from './routes';
import { formatMoney } from './money';
import { humanize } from './format';

const TITLES: Readonly<Record<string, string>> = {
  'kyc.submitted': 'We received your identity verification',
  'kyc.approved': 'Your identity has been verified',
  'kyc.rejected': 'Action needed on your identity verification',
  kyc_approved: 'Your identity has been verified',
  kyc_rejected: 'Action needed on your identity verification',
  'support.created': 'Support request opened',
  'support.reply': 'New reply on your support request',
  'support.closed': 'Support request closed',
  'payments.payee_added': 'Payee added',
  'payments.payee_removed': 'Payee removed',
  'payments.transfer_sent': 'Transfer sent',
  'payments.transfer_received': 'You received money',
  'payments.external_transfer_initiated': 'Transfer to another bank started',
  'payments.external_transfer_submitted': 'Transfer submitted to the network',
  'payments.external_transfer_settled': 'Transfer completed',
  'payments.external_transfer_returned': 'Transfer returned',
  'payments.transfer_cancelled': 'Transfer cancelled',
  'payments.schedule_created': 'Transfer scheduled',
  'payments.schedule_executed': 'Scheduled transfer sent',
  'payments.schedule_occurrence_failed': 'A scheduled transfer could not be sent',
  'payments.schedule_failed': 'Scheduled transfer stopped',
  'payments.schedule_cancelled': 'Scheduled transfer cancelled',
  card_issued: 'New card issued',
  card_details_viewed: 'Your card number was viewed',
  card_frozen: 'Card frozen',
  card_unfrozen: 'Card unfrozen',
  card_reported_lost: 'Card blocked',
  card_replacement_issued: 'Replacement card issued',
  card_limits_updated: 'Card limits changed',
  card_pin_changed: 'Card PIN changed',
  card_pin_locked: 'Card PIN locked',
  card_purchase_approved: 'Card purchase approved',
  card_purchase_declined: 'Card purchase declined',
  card_purchase_reversed: 'Card purchase reversed',
  card_purchase_posted: 'Card purchase posted',
  card_refund_posted: 'Card refund posted',
  adjustment_rejected: 'Adjustment request rejected',
};

function str(d: NotificationData, k: string): string | undefined {
  const v = Object.prototype.hasOwnProperty.call(d, k) ? d[k] : undefined;
  return typeof v === 'string' && v.length > 0 ? v.slice(0, 120) : undefined;
}

export interface RenderedNotification {
  title: string;
  details: string[];
  link: string | null;
}

export function renderNotification(n: Notification): RenderedNotification {
  const d = n.data ?? {};
  const title = Object.prototype.hasOwnProperty.call(TITLES, n.template) ? TITLES[n.template]! : 'Message from SecureBank';
  const details: string[] = [];
  const reference = str(d, 'reference');
  if (reference) details.push(`Reference ${reference}`);
  const last4 = str(d, 'last4');
  if (last4 && /^\d{4}$/.test(last4)) details.push(`Card ending ${last4}`);
  const amount = str(d, 'amount');
  const currency = str(d, 'currency');
  if (amount && currency) details.push(formatMoney(amount, currency));
  const merchant = str(d, 'merchant') ?? str(d, 'merchantName');
  if (merchant) details.push(merchant);
  const reason = str(d, 'reason') ?? str(d, 'declineReason');
  if (reason && /^[a-z_]{1,40}$/.test(reason)) details.push(humanize(reason));

  let link: string | null = null;
  if (n.template === 'kyc.submitted' || n.template === 'kyc.approved' || n.template === 'kyc.rejected' || n.template.startsWith('kyc_')) link = paths.kyc;
  else if (n.template.startsWith('support.')) link = paths.support;
  else link =
    linkForTarget('card', str(d, 'replacementCardId') ?? str(d, 'cardId')) ??
    linkForTarget('transfer', str(d, 'transferId')) ??
    (str(d, 'scheduleId') ? paths.scheduled : null) ??
    (n.template.startsWith('payments.payee') ? paths.payees : null);
  return { title, details, link };
}
