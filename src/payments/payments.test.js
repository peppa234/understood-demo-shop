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

test('concurrent refunds on one payment are applied one at a time', async () => {
  const provider = new FakePaymentProvider();
  const { services, payment, admin } = await paidOrder({ provider });
  const results = await Promise.all([300, 400].map((amountCents) =>
    services.refunds.refund(payment.id, { amountCents, reason: 'damaged' }, admin.id)));

  const after = services.payments.get(payment.id);
  assert.equal(after.refundedCents, 700);
  assert.deepEqual(after.refunds.map((r) => r.amountCents), [300, 400]);
  assert.equal(provider.refundedCents(payment.chargeId), 700);
  assert.equal(results[1].refundedCents, 700);
});

test('a concurrent refund that no longer fits is rejected after the first one finishes', async () => {
  const provider = new FakePaymentProvider();
  const { services, payment, admin } = await paidOrder({ provider });
  const [first, second] = await Promise.allSettled([
    services.refunds.refund(payment.id, { amountCents: payment.amountCents - 100, reason: 'other' }, admin.id),
    services.refunds.refund(payment.id, { amountCents: 200, reason: 'other' }, admin.id),
  ]);

  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(second.reason.status, 409);
  assert.equal(second.reason.code, 'amount_too_large');
  const after = services.payments.get(payment.id);
  assert.equal(after.refundedCents, payment.amountCents - 100);
  assert.equal(provider.refundedCents(payment.chargeId), after.refundedCents);
});

test('a failed refund does not block the next one', async () => {
  const provider = new FakePaymentProvider();
  const { services, payment, admin } = await paidOrder({ provider });
  provider.failNext('provider_unavailable');
  const [failed, ok] = await Promise.allSettled([
    services.refunds.refund(payment.id, { amountCents: 300, reason: 'other' }, admin.id),
    services.refunds.refund(payment.id, { amountCents: 400, reason: 'other' }, admin.id),
  ]);

  assert.equal(failed.status, 'rejected');
  assert.equal(ok.status, 'fulfilled');
  assert.equal(services.payments.get(payment.id).refundedCents, 400);
  assert.equal(provider.refundedCents(payment.chargeId), 400);
});

test('refunds on different payments do not wait for each other', async () => {
  // A provider whose refunds hang until released, to see which calls have started.
  const provider = new FakePaymentProvider();
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const realRefund = provider.refund.bind(provider);
  provider.refund = async (args) => {
    started.push(args.chargeId);
    await gate;
    return realRefund(args);
  };

  const shop = await buildShop({ provider });
  const pay = async () => {
    const order = shop.services.orders.create(shop.customer.id, ITEMS);
    return shop.services.payments.capture(shop.customer, order.id);
  };
  const [a, b] = [await pay(), await pay()];
  const refunds = [a, b].map((p) => shop.services.refunds.refund(p.id, { amountCents: 100, reason: 'other' }, shop.admin.id));

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), [a.chargeId, b.chargeId].sort());
  release();
  await Promise.all(refunds);
});
