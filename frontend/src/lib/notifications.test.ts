import { describe, expect, it } from 'vitest';
import { renderNotification } from './notifications';
import { signedAmount } from './money';
import type { Notification } from '../api/types';

const n = (template: string, data: Notification['data']): Notification => ({
  id: '1', template, data, createdAt: '2026-01-01T00:00:00.000Z', readAt: null, read: false,
});

describe('renderNotification', () => {
  it('links KYC templates to the verification page', () => {
    expect(renderNotification(n('kyc.approved', {})).link).toBe('/kyc');
    expect(renderNotification(n('kyc.rejected', {})).title).toMatch(/Action needed/);
  });
  it('derives card links only from UUIDs', () => {
    expect(renderNotification(n('card_frozen', { cardId: '7f1e8f0a-5c1b-4f53-9a0e-1f2b3c4d5e6f', last4: '1234' })).link).toBe(
      '/cards/7f1e8f0a-5c1b-4f53-9a0e-1f2b3c4d5e6f',
    );
    expect(renderNotification(n('card_frozen', { cardId: 'javascript:alert(1)' })).link).toBeNull();
    expect(renderNotification(n('card_frozen', { cardId: '//evil.example' })).link).toBeNull();
  });
  it('falls back to a generic title for unknown templates', () => {
    expect(renderNotification(n('<img src=x>', {})).title).toBe('Message from SecureBank');
  });
});

describe('signedAmount', () => {
  it('negates debits and keeps credits', () => {
    expect(signedAmount('12.50', 'debit')).toBe('-12.50');
    expect(signedAmount('12.50', 'credit')).toBe('12.50');
  });
});
