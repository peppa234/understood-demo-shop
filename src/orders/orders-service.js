import { forbidden, notFound } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';
import { priceOrder } from './pricing.js';
import { OrderStatus, transition } from './state-machine.js';

// Orders above this total wait for a fraud review after payment (100,000 cents = €1,000).
export const FRAUD_REVIEW_THRESHOLD_CENTS = 100_000;

export const needsFraudReview = (order) => order.totalCents > FRAUD_REVIEW_THRESHOLD_CENTS;

export function createOrdersService({ bus, clock = systemClock }) {
  const orders = new Map();

  function get(orderId) {
    const order = orders.get(orderId);
    if (!order) throw notFound(`Order ${orderId}`);
    return order;
  }

  // Customers see their own orders; admins see all.
  function getFor(user, orderId) {
    const order = get(orderId);
    if (user.role !== 'admin' && order.userId !== user.id) throw notFound(`Order ${orderId}`);
    return order;
  }

  function save(order) {
    orders.set(order.id, order);
    return order;
  }

  function move(orderId, to, meta) {
    return save(transition(get(orderId), to, { at: clock.now(), ...meta }));
  }

  function create(userId, items, discountCode) {
    const now = clock.now();
    const totals = priceOrder(items, discountCode);
    return save({
      id: newId('ord'),
      userId,
      items: items.map(({ sku, unitPriceCents, quantity }) => ({ sku, unitPriceCents, quantity })),
      discountCode: discountCode ?? null,
      ...totals,
      status: OrderStatus.PENDING,
      paymentId: null,
      trackingNumber: null,
      createdAt: now,
      updatedAt: now,
      history: [],
    });
  }

  // A high-value order moves on to on_hold straight away; the history keeps both moves.
  async function markPaid(orderId, paymentId) {
    let order = save({ ...move(orderId, OrderStatus.PAID), paymentId });
    if (needsFraudReview(order)) order = move(orderId, OrderStatus.ON_HOLD, { note: 'fraud review' });
    await bus.emit('order.paid', { order });
    return order;
  }

  // After the fraud review: back to paid, so it can ship. Admins only.
  function release(user, orderId) {
    if (user.role !== 'admin') throw forbidden('Only an admin can release an order on hold');
    return move(orderId, OrderStatus.PAID, { by: user.id, note: 'released after fraud review' });
  }

  async function ship(orderId, trackingNumber, by) {
    const order = save({ ...move(orderId, OrderStatus.SHIPPED, { by }), trackingNumber });
    await bus.emit('order.shipped', { order });
    return order;
  }

  function deliver(orderId) {
    return move(orderId, OrderStatus.DELIVERED);
  }

  // Returns the order if this user may cancel it now, else throws.
  function assertCancellable(user, orderId) {
    const order = getFor(user, orderId);
    // Customers may cancel only before shipping, and never while the order is on hold for
    // review (an admin decides then); the state machine enforces the rest.
    if (user.role !== 'admin' && order.status === OrderStatus.ON_HOLD) {
      throw forbidden('This order is being reviewed; please contact support to cancel it');
    }
    if (user.role !== 'admin' && order.status !== OrderStatus.PENDING && order.status !== OrderStatus.PAID) {
      throw forbidden('This order can no longer be cancelled');
    }
    return order;
  }

  // refundedCents: money given back as part of this cancellation (see cancellation.js), so the
  // customer's cancellation email can say how much.
  async function cancel(user, orderId, reason, { refundedCents = 0 } = {}) {
    assertCancellable(user, orderId);
    const cancelled = move(orderId, OrderStatus.CANCELLED, { by: user.id, note: reason });
    await bus.emit('order.cancelled', { order: cancelled, reason, refundedCents });
    return cancelled;
  }

  // A refund that does not change the order's state (one made while cancelling) still goes in
  // the history.
  function recordRefund(orderId, { amountCents, refundId, by }) {
    const order = get(orderId);
    return save({ ...order, history: [...order.history, { event: 'refund', amountCents, refundId, at: clock.now(), by }] });
  }

  function markRefunded(orderId) {
    return move(orderId, OrderStatus.REFUNDED);
  }

  return { get, getFor, create, markPaid, release, ship, deliver, assertCancellable, cancel, recordRefund, markRefunded };
}
