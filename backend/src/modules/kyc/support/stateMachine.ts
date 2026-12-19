/**
 * Support ticket status machine.
 *
 *            customer msg                 staff reply
 *   open ───────────────► awaiting_support ─────────► awaiting_customer
 *    │  ▲                      ▲     │                    │
 *    │  │ staff reopen         │     └──── staff reply ───┘ (stays)
 *    │  │                      └──────── customer msg ────┘
 *    ▼  │
 *  closed ◄──────────── any non-closed state (customer or staff close)
 *
 * Internal notes never change status. Closed tickets accept internal notes only; a customer
 * cannot reopen a closed ticket (they open a new one), staff can.
 */
export const TICKET_STATUSES = ['open', 'awaiting_customer', 'awaiting_support', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export type TicketEvent =
  | 'customer_message'
  | 'staff_reply'
  | 'internal_note'
  | 'customer_close'
  | 'staff_close'
  | 'staff_reopen'
  | 'staff_set_awaiting_customer'
  | 'staff_set_awaiting_support';

/** Explicit allow-list of transitions; anything absent is illegal. */
const TRANSITIONS: Readonly<Record<TicketStatus, Partial<Record<TicketEvent, TicketStatus>>>> = {
  open: {
    customer_message: 'awaiting_support',
    staff_reply: 'awaiting_customer',
    internal_note: 'open',
    customer_close: 'closed',
    staff_close: 'closed',
    staff_set_awaiting_customer: 'awaiting_customer',
    staff_set_awaiting_support: 'awaiting_support',
  },
  awaiting_support: {
    customer_message: 'awaiting_support',
    staff_reply: 'awaiting_customer',
    internal_note: 'awaiting_support',
    customer_close: 'closed',
    staff_close: 'closed',
    staff_set_awaiting_customer: 'awaiting_customer',
  },
  awaiting_customer: {
    customer_message: 'awaiting_support',
    staff_reply: 'awaiting_customer',
    internal_note: 'awaiting_customer',
    customer_close: 'closed',
    staff_close: 'closed',
    staff_set_awaiting_support: 'awaiting_support',
  },
  closed: {
    internal_note: 'closed',
    staff_reopen: 'open',
  },
};

/** Next status for `event` from `from`, or null if the transition is not allowed. */
export function nextStatus(from: TicketStatus, event: TicketEvent): TicketStatus | null {
  return TRANSITIONS[from][event] ?? null;
}

/** Map a staff "set status" request to the event that would produce it. */
export function staffEventFor(target: TicketStatus, from: TicketStatus): TicketEvent | null {
  switch (target) {
    case 'closed':
      return 'staff_close';
    case 'open':
      return from === 'closed' ? 'staff_reopen' : null;
    case 'awaiting_customer':
      return 'staff_set_awaiting_customer';
    case 'awaiting_support':
      return 'staff_set_awaiting_support';
  }
}
