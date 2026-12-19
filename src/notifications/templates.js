const euros = (cents) => `€${(cents / 100).toFixed(2)}`;

const TEMPLATES = {
  order_paid: ({ order }) => ({
    subject: `Order ${order.id} confirmed`,
    body: `Thanks! We received your payment of ${euros(order.totalCents)}. We'll let you know when it ships.`,
  }),
  order_shipped: ({ order }) => ({
    subject: `Order ${order.id} is on its way`,
    body: `Your order has shipped. Tracking number: ${order.trackingNumber}.`,
  }),
  order_cancelled: ({ order, reason, refundedCents = 0 }) => ({
    subject: `Order ${order.id} cancelled`,
    body: `Your order was cancelled${reason ? ` (${reason})` : ''}.`
      + (refundedCents > 0
        ? ` We refunded ${euros(refundedCents)}. It can take 5 to 10 business days to appear on your statement.`
        : ''),
  }),
  refund_issued: ({ order, amountCents }) => ({
    subject: `Refund for order ${order.id}`,
    body: `We refunded ${euros(amountCents)}. It can take 5 to 10 business days to appear on your statement.`,
  }),
};

export function render(type, data) {
  const template = TEMPLATES[type];
  if (!template) throw new Error(`Unknown notification type ${type}`);
  return template(data);
}
