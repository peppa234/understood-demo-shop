import { conflict } from '../shared/errors.js';

export const OrderStatus = Object.freeze({
  PENDING: 'pending',
  PAID: 'paid',
  // Paid, but waiting for a fraud review before it may ship (high-value orders).
  ON_HOLD: 'on_hold',
  SHIPPED: 'shipped',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
  REFUNDED: 'refunded',
});

// Allowed moves. Terminal states have no outgoing transitions.
const TRANSITIONS = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled', 'refunded', 'on_hold'],
  on_hold: ['paid', 'cancelled'],
  shipped: ['delivered', 'refunded'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: [],
};

export function canTransition(from, to) {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminal(status) {
  return (TRANSITIONS[status] ?? []).length === 0;
}

// Returns a new order object; the history keeps who moved it and when.
export function transition(order, to, { at, by = 'system', note } = {}) {
  if (!canTransition(order.status, to)) {
    throw conflict('invalid_transition', `Cannot move order ${order.id} from ${order.status} to ${to}`);
  }
  const entry = { from: order.status, to, at, by, ...(note ? { note } : {}) };
  return { ...order, status: to, updatedAt: at, history: [...order.history, entry] };
}
