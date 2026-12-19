import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, ITEMS } from '../../test/helpers.js';
import { priceOrder } from './pricing.js';
import { FRAUD_REVIEW_THRESHOLD_CENTS, needsFraudReview } from './orders-service.js';
import { canTransition, isTerminal, OrderStatus, transition } from './state-machine.js';

// 90,000 + 20% tax = 108,000 cents: above the review threshold.
const BIG_ORDER = [{ sku: 'TV-65', unitPriceCents: 90_000, quantity: 1 }];

async function heldOrder() {
  const shop = await buildShop();
  const order = shop.services.orders.create(shop.customer.id, BIG_ORDER);
  await shop.services.payments.capture(shop.customer, order.id);
  return { ...shop, order };
}

test('pricing applies the discount before tax and rounds to cents', () => {
  // subtotal 4499, 10% off = 450 -> 4049, tax 20% = 809.8 -> 810
  assert.deepEqual(priceOrder(ITEMS, 'welcome10'), {
    subtotalCents: 4499, discountCents: 450, taxCents: 810, totalCents: 4859,
  });
});

test('fixed discount needs a minimum subtotal', () => {
  assert.throws(() => priceOrder([{ sku: 'PEN', unitPriceCents: 150, quantity: 1 }], 'FLAT500'), /at least 2000/);
  assert.equal(priceOrder(ITEMS, 'FLAT500').discountCents, 500);
});

test('invalid items are rejected', () => {
  assert.throws(() => priceOrder([]), /at least one item/);
  assert.throws(() => priceOrder([{ sku: 'X', unitPriceCents: 10.5, quantity: 1 }]), /Invalid price/);
  assert.throws(() => priceOrder([{ sku: 'X', unitPriceCents: 100, quantity: 51 }]), /Quantity/);
});

test('state machine allows only defined moves', () => {
  assert.ok(canTransition('pending', 'paid'));
  assert.ok(canTransition('shipped', 'refunded'));
  assert.equal(canTransition('shipped', 'cancelled'), false);
  assert.equal(canTransition('refunded', 'paid'), false);
  const order = { id: 'ord_1', status: 'pending', history: [] };
  const paid = transition(order, OrderStatus.PAID, { at: 1 });
  assert.equal(paid.history.length, 1);
  assert.equal(order.status, 'pending'); // the original is not mutated
  assert.throws(() => transition(paid, OrderStatus.DELIVERED, { at: 2 }), /Cannot move/);
});

test('customers cannot see or cancel other people\'s orders', async () => {
  const { services, customer, admin } = await buildShop();
  const order = services.orders.create(customer.id, ITEMS);
  const stranger = { id: 'usr_other', role: 'customer' };
  assert.throws(() => services.orders.getFor(stranger, order.id), /not found/);
  await assert.rejects(services.orders.cancel(stranger, order.id), /not found/);
  assert.equal(services.orders.getFor(admin, order.id).id, order.id);
});

test('customers cannot cancel a shipped order', async () => {
  const { services, customer, admin } = await buildShop();
  const order = services.orders.create(customer.id, ITEMS);
  await services.payments.capture(customer, order.id);
  await services.orders.ship(order.id, 'TRACK-1', admin.id);
  await assert.rejects(services.orders.cancel(customer, order.id), /no longer be cancelled/);
});

test('on_hold can go back to paid or be cancelled, and is not terminal', () => {
  assert.ok(canTransition('paid', 'on_hold'));
  assert.ok(canTransition('on_hold', 'paid'));
  assert.ok(canTransition('on_hold', 'cancelled'));
  assert.equal(canTransition('on_hold', 'shipped'), false);
  assert.equal(canTransition('on_hold', 'refunded'), false);
  assert.equal(isTerminal('on_hold'), false);
});

test('only orders above the threshold need a review', () => {
  assert.equal(FRAUD_REVIEW_THRESHOLD_CENTS, 100_000);
  assert.equal(needsFraudReview({ totalCents: 100_000 }), false);
  assert.equal(needsFraudReview({ totalCents: 100_001 }), true);
});

test('paying a high-value order puts it on hold, with both moves in the history', async () => {
  const { services, order } = await heldOrder();
  const held = services.orders.get(order.id);
  assert.equal(held.status, 'on_hold');
  assert.deepEqual(held.history.map((h) => [h.from, h.to]), [['pending', 'paid'], ['paid', 'on_hold']]);
});

test('an order of exactly the threshold is not held', async () => {
  const { services, customer } = await buildShop();
  // 83,333 + 16,667 tax = 100,000 cents.
  const order = services.orders.create(customer.id, [{ sku: 'SOFA', unitPriceCents: 83_333, quantity: 1 }]);
  assert.equal(order.totalCents, 100_000);
  await services.payments.capture(customer, order.id);
  assert.equal(services.orders.get(order.id).status, 'paid');
});

test('an order on hold cannot ship until an admin releases it', async () => {
  const { services, order, admin, customer } = await heldOrder();
  await assert.rejects(services.orders.ship(order.id, 'TRACK-9', admin.id),
    (err) => err.status === 409 && err.code === 'invalid_transition');
  assert.throws(() => services.orders.release(customer, order.id), /Only an admin/);

  const released = services.orders.release(admin, order.id);
  assert.equal(released.status, 'paid');
  assert.equal(released.history.at(-1).by, admin.id);
  const shipped = await services.orders.ship(order.id, 'TRACK-9', admin.id);
  assert.equal(shipped.status, 'shipped');
});

test('customers cannot cancel an order on hold, admins can', async () => {
  const { services, order, admin, customer } = await heldOrder();
  await assert.rejects(services.orders.cancel(customer, order.id, 'too slow'), /being reviewed/);
  const cancelled = await services.orders.cancel(admin, order.id, 'fraud suspected');
  assert.equal(cancelled.status, 'cancelled');
});

test('releasing an order that is not on hold is refused', async () => {
  const { services, customer, admin } = await buildShop();
  const order = services.orders.create(customer.id, ITEMS);
  await services.payments.capture(customer, order.id);
  assert.throws(() => services.orders.release(admin, order.id), (err) => err.code === 'invalid_transition');
});
