import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, ITEMS } from '../../test/helpers.js';
import { FakePaymentProvider } from './provider.js';

async function paidOrder(overrides) {
  const shop = await buildShop(overrides);
  const order = shop.services.orders.create(shop.customer.id, ITEMS);
  const payment = await shop.services.payments.capture(shop.customer, order.id);
  return { ...shop, order, payment };
}

test('capture charges the total and marks the order paid', async () => {
  const { services, order, payment } = await paidOrder();
  assert.equal(payment.amountCents, order.totalCents);
  assert.equal(services.orders.get(order.id).status, 'paid');
  assert.equal(services.orders.get(order.id).paymentId, payment.id);
});

test('a provider failure leaves the order pending', async () => {
  const provider = new FakePaymentProvider();
  const shop = await buildShop({ provider });
  const order = shop.services.orders.create(shop.customer.id, ITEMS);
  provider.failNext('card_declined', { retryable: false });
  await assert.rejects(shop.services.payments.capture(shop.customer, order.id), /card_declined/);
  assert.equal(shop.services.orders.get(order.id).status, 'pending');
});

test('partial refunds add up, and the last one refunds the order', async () => {
  const { services, order, payment, admin } = await paidOrder();
  const first = await services.refunds.refund(payment.id, { amountCents: 1000, reason: 'damaged' }, admin.id);
  assert.equal(first.status, 'partially_refunded');
  assert.equal(services.orders.get(order.id).status, 'paid');

  const rest = payment.amountCents - 1000;
  const second = await services.refunds.refund(payment.id, { amountCents: rest, reason: 'damaged' }, admin.id);
  assert.equal(second.status, 'refunded');
  assert.equal(second.refunds.length, 2);
  assert.equal(services.orders.get(order.id).status, 'refunded');
});

test('refunds cannot exceed what is left', async () => {
  const { services, payment, admin } = await paidOrder();
  await services.refunds.refund(payment.id, { amountCents: 2000, reason: 'other' }, admin.id);
  await assert.rejects(
    services.refunds.refund(payment.id, { amountCents: payment.amountCents, reason: 'other' }, admin.id),
    /left to refund/,
  );
});

test('refund input is validated', async () => {
  const { services, payment, admin } = await paidOrder();
  await assert.rejects(services.refunds.refund(payment.id, { amountCents: 0, reason: 'other' }, admin.id), /positive/);
  await assert.rejects(services.refunds.refund(payment.id, { amountCents: 100, reason: 'nope' }, admin.id), /reason/);
});

test('cancelled orders cannot be refunded', async () => {
  const { services, order, payment, admin, customer } = await paidOrder();
  await services.orders.cancel(customer, order.id, 'changed my mind');
  await assert.rejects(
    services.refunds.refund(payment.id, { amountCents: 100, reason: 'customer_request' }, admin.id),
    /nothing to refund/,
  );
});
