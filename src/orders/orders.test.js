import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, ITEMS } from '../../test/helpers.js';
import { priceOrder } from './pricing.js';
import { canTransition, OrderStatus, transition } from './state-machine.js';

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
