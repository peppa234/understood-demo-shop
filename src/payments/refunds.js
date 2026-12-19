import { AppError, badRequest, conflict } from '../shared/errors.js';
import { systemClock } from '../shared/runtime.js';
import { OrderStatus } from '../orders/state-machine.js';
import { PaymentStatus } from './payments-service.js';

// Orders in these states have money that can be given back.
const REFUNDABLE_ORDER_STATES = new Set([OrderStatus.PAID, OrderStatus.SHIPPED, OrderStatus.DELIVERED]);
export const REFUND_REASONS = ['damaged', 'not_received', 'wrong_item', 'customer_request', 'other'];

export function createRefundsService({ provider, payments, orders, bus, clock = systemClock }) {
  // Tail of the refund queue for each payment. Refunds for one payment run one after
  // another, so each validates against the amounts the previous one left behind;
  // refunds for different payments do not wait for each other.
  const queues = new Map();

  function enqueue(paymentId, work) {
    const previous = queues.get(paymentId) ?? Promise.resolve();
    // A failed refund must not block the ones queued behind it.
    const run = previous.catch(() => {}).then(work);
    queues.set(paymentId, run);
    // Drop the entry once this is the last refund, so the map does not grow forever.
    const cleanUp = () => {
      if (queues.get(paymentId) === run) queues.delete(paymentId);
    };
    run.then(cleanUp, cleanUp);
    return run;
  }

  // Refund part or all of a captured payment. When the whole amount has been refunded,
  // the payment becomes "refunded" and so does the order, except for a refund made while
  // cancelling (forCancellation): that order ends up cancelled, not refunded.
  function refund(paymentId, request, by, options = {}) {
    return enqueue(paymentId, () => refundNow(paymentId, request, by, options));
  }

  async function refundNow(paymentId, { amountCents, reason }, by, { forCancellation = false } = {}) {
    const payment = payments.get(paymentId);
    const order = orders.get(payment.orderId);

    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw badRequest('invalid_amount', 'amountCents must be a positive integer');
    }
    if (!REFUND_REASONS.includes(reason)) {
      throw badRequest('invalid_reason', `reason must be one of ${REFUND_REASONS.join(', ')}`);
    }
    if (payment.status === PaymentStatus.REFUNDED) {
      throw conflict('already_refunded', `Payment ${paymentId} is already fully refunded`);
    }
    // An order on hold for review can only be refunded by cancelling it (it cannot become "refunded").
    const cancellingHeld = forCancellation && order.status === OrderStatus.ON_HOLD;
    if (!REFUNDABLE_ORDER_STATES.has(order.status) && !cancellingHeld) {
      throw conflict('not_refundable', `Order ${order.id} is ${order.status}; nothing to refund`);
    }
    const remaining = payment.amountCents - payment.refundedCents;
    if (amountCents > remaining) {
      throw conflict('amount_too_large', `Only ${remaining} cents left to refund`);
    }

    let result;
    try {
      result = await provider.refund({ chargeId: payment.chargeId, amountCents });
    } catch (err) {
      throw new AppError(502, 'refund_failed', `Payment provider error: ${err.code ?? err.message}`);
    }

    const refundedCents = payment.refundedCents + amountCents;
    const fullyRefunded = refundedCents === payment.amountCents;
    const updated = payments.save({
      ...payment,
      refundedCents,
      status: fullyRefunded ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
      refunds: [...payment.refunds, { id: result.refundId, amountCents, reason, by, at: clock.now() }],
    });

    if (fullyRefunded && !forCancellation) orders.markRefunded(order.id);
    await bus.emit('payment.refunded', {
      payment: updated, order: orders.get(order.id), amountCents, reason, refundId: result.refundId, forCancellation,
    });
    return updated;
  }

  return { refund };
}
