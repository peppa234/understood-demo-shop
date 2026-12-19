import { AppError, conflict, notFound } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';
import { OrderStatus } from '../orders/state-machine.js';

export const PaymentStatus = Object.freeze({
  CAPTURED: 'captured',
  PARTIALLY_REFUNDED: 'partially_refunded',
  REFUNDED: 'refunded',
});

// Capture retries provider errors marked retryable: 3 attempts in total, waiting 200 ms and then
// 400 ms (doubling each time, never more than 2 s).
export const CAPTURE_RETRY = Object.freeze({ maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 2000 });

export const captureDelay = (attempt, { baseDelayMs, maxDelayMs } = CAPTURE_RETRY) =>
  Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPaymentsService({ provider, orders, clock = systemClock, retry = {} }) {
  const payments = new Map();
  const sleep = retry.sleep ?? realSleep;

  function get(paymentId) {
    const payment = payments.get(paymentId);
    if (!payment) throw notFound(`Payment ${paymentId}`);
    return payment;
  }

  // Every attempt sends the same idempotency key. If the provider charged the card but the
  // response never reached us (a timeout), the retry gets the existing charge back instead of
  // charging the customer a second time.
  async function chargeWithRetry(request) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await provider.charge(request);
      } catch (err) {
        if (err?.retryable !== true || attempt + 1 >= CAPTURE_RETRY.maxAttempts) throw err;
        await sleep(captureDelay(attempt));
      }
    }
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
      charge = await chargeWithRetry({ amountCents: order.totalCents, idempotencyKey: `order-${orderId}` });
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
