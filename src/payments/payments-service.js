import { AppError, conflict, notFound } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';
import { OrderStatus } from '../orders/state-machine.js';

export const PaymentStatus = Object.freeze({
  CAPTURED: 'captured',
  PARTIALLY_REFUNDED: 'partially_refunded',
  REFUNDED: 'refunded',
});

export function createPaymentsService({ provider, orders, clock = systemClock }) {
  const payments = new Map();

  function get(paymentId) {
    const payment = payments.get(paymentId);
    if (!payment) throw notFound(`Payment ${paymentId}`);
    return payment;
  }

  // Charge the order total and mark the order paid. The idempotency key is derived from the
  // order, so a retried request never charges the card twice.
  async function capture(user, orderId) {
    const order = orders.getFor(user, orderId);
    if (order.status !== OrderStatus.PENDING) {
      throw conflict('not_payable', `Order ${orderId} is ${order.status}, not pending`);
    }

    let charge;
    try {
      charge = await provider.charge({ amountCents: order.totalCents, idempotencyKey: `order-${orderId}` });
    } catch (err) {
      throw new AppError(502, 'payment_failed', `Payment provider error: ${err.code ?? err.message}`);
    }

    const payment = {
      id: newId('pay'),
      orderId,
      chargeId: charge.chargeId,
      amountCents: order.totalCents,
      refundedCents: 0,
      refunds: [],
      status: PaymentStatus.CAPTURED,
      capturedAt: clock.now(),
    };
    payments.set(payment.id, payment);
    await orders.markPaid(orderId, payment.id);
    return payment;
  }

  function save(payment) {
    payments.set(payment.id, payment);
    return payment;
  }

  return { get, capture, save };
}
