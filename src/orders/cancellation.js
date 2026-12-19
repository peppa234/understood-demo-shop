import { OrderStatus } from './state-machine.js';

export const CANCELLATION_REFUND_REASON = 'customer_request';

// Cancelling a paid order gives the money back first. This service sits between orders and
// payments (both are injected), so neither module has to import the other.
export function createCancellationService({ orders, payments, refunds }) {
  // Refund whatever is still captured, then cancel. If the provider refuses the refund, the
  // refund call throws 502 refund_failed before anything changed and the order stays paid.
  async function cancel(user, orderId, reason) {
    const order = orders.assertCancellable(user, orderId);
    let refundedCents = 0;
    // A paid order, or one on hold for fraud review (only an admin may cancel that one): either way
    // the money was captured.
    if ((order.status === OrderStatus.PAID || order.status === OrderStatus.ON_HOLD) && order.paymentId) {
      const payment = payments.get(order.paymentId);
      const remaining = payment.amountCents - payment.refundedCents;
      if (remaining > 0) {
        const refunded = await refunds.refund(payment.id, { amountCents: remaining, reason: CANCELLATION_REFUND_REASON },
          user.id, { forCancellation: true });
        refundedCents = remaining;
        orders.recordRefund(orderId, { amountCents: remaining, refundId: refunded.refunds.at(-1).id, by: user.id });
      }
    }
    return orders.cancel(user, orderId, reason, { refundedCents });
  }

  return { cancel };
}
