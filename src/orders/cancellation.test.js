import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, ITEMS } from '../../test/helpers.js';
import { FakeEmailChannel } from '../notifications/notifier.js';
import { FakePaymentProvider } from '../payments/provider.js';

async function paidOrder() {
  const provider = new FakePaymentProvider();
  const channel = new FakeEmailChannel();
  const shop = await buildShop({ provider, channel });
  const order = shop.services.orders.create(shop.customer.id, ITEMS);
  const payment = await shop.services.payments.capture(shop.customer, order.id);
  return { ...shop, provider, channel, order, payment };
}

test('cancelling a paid order refunds it, then cancels it', async () => {
  const { services, provider, channel, customer, order, payment } = await paidOrder();
  const cancelled = await services.cancellation.cancel(customer, order.id, 'changed my mind');

  assert.equal(cancelled.status, 'cancelled');
  const after = services.payments.get(payment.id);
  assert.equal(after.status, 'refunded');
  assert.equal(after.refundedCents, payment.amountCents);
  assert.equal(after.refunds[0].reason, 'customer_request');
  assert.equal(provider.refundedCents(payment.chargeId), payment.amountCents);
  const history = services.orders.get(order.id).history;
  assert.deepEqual(history.map((h) => h.event ?? `${h.from}->${h.to}`), ['pending->paid', 'refund', 'paid->cancelled']);
  assert.equal(history[1].amountCents, payment.amountCents);

  // One email for both: the cancellation states the refund; no separate refund email.
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_paid', 'order_cancelled']);
  assert.match(channel.sent[1].body, /We refunded €53\.99/);
});

test('only what is still captured is refunded when cancelling', async () => {
  const { services, channel, customer, admin, order, payment } = await paidOrder();
  await services.refunds.refund(payment.id, { amountCents: 1000, reason: 'damaged' }, admin.id);
  await services.cancellation.cancel(customer, order.id);

  const after = services.payments.get(payment.id);
  assert.equal(after.status, 'refunded');
  assert.deepEqual(after.refunds.map((r) => r.amountCents), [1000, payment.amountCents - 1000]);
  assert.match(channel.sent.at(-1).body, /We refunded €43\.99/);
});

test('if the refund fails, the order stays paid and nothing is half-done', async () => {
  const { services, provider, channel, customer, order, payment } = await paidOrder();
  provider.failNext('provider_unavailable');
  await assert.rejects(services.cancellation.cancel(customer, order.id),
    (err) => err.status === 502 && err.code === 'refund_failed');

  assert.equal(services.orders.get(order.id).status, 'paid');
  assert.equal(services.orders.get(order.id).history.length, 1);
  const after = services.payments.get(payment.id);
  assert.equal(after.refundedCents, 0);
  assert.equal(after.status, 'captured');
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_paid']);
});

test('cancelling a pending order works as before, without a refund', async () => {
  const channel = new FakeEmailChannel();
  const { services, customer } = await buildShop({ channel });
  const order = services.orders.create(customer.id, ITEMS);
  const cancelled = await services.cancellation.cancel(customer, order.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_cancelled']);
  assert.doesNotMatch(channel.sent[0].body, /refunded/);
});

test('shipped orders still cannot be cancelled by the customer', async () => {
  const { services, customer, admin, order, payment } = await paidOrder();
  await services.orders.ship(order.id, 'TRACK-2', admin.id);
  await assert.rejects(services.cancellation.cancel(customer, order.id), /no longer be cancelled/);
  assert.equal(services.payments.get(payment.id).refundedCents, 0);
});

test('an admin cancelling an order on hold for fraud review refunds it too; the customer may not cancel it', async () => {
  const provider = new FakePaymentProvider();
  const { services, customer, admin } = await buildShop({ provider });
  const order = services.orders.create(customer.id, [{ sku: 'TV-65', unitPriceCents: 90000, quantity: 2 }]);
  const payment = await services.payments.capture(customer, order.id);
  assert.equal(services.orders.get(order.id).status, 'on_hold');

  await assert.rejects(services.cancellation.cancel(customer, order.id), /being reviewed/);
  const cancelled = await services.cancellation.cancel(admin, order.id, 'fraud confirmed');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(services.payments.get(payment.id).status, 'refunded');
  assert.equal(provider.refundedCents(payment.chargeId), payment.amountCents);
  assert.ok(services.orders.get(order.id).history.some((h) => h.event === 'refund'));
});
