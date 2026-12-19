import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildShop, ITEMS } from './helpers.js';

let server;
let base;

before(async () => {
  const { app } = await buildShop({ clock: { now: () => Date.now() } });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const login = async (email, password) => (await call('POST', '/auth/login', { body: { email, password } })).body.accessToken;

test('order -> payment -> refund over HTTP', async () => {
  const customer = await login('alex@shop.test', 'customer-password');
  const admin = await login('admin@shop.test', 'admin-password');

  const order = await call('POST', '/orders', { token: customer, body: { items: ITEMS } });
  assert.equal(order.status, 201);

  const payment = await call('POST', '/payments', { token: customer, body: { orderId: order.body.id } });
  assert.equal(payment.status, 201);

  const denied = await call('POST', `/payments/${payment.body.id}/refunds`, {
    token: customer, body: { amountCents: 100, reason: 'damaged' },
  });
  assert.equal(denied.status, 403);

  const refund = await call('POST', `/payments/${payment.body.id}/refunds`, {
    token: admin, body: { amountCents: 100, reason: 'damaged' },
  });
  assert.equal(refund.status, 201);
  assert.equal(refund.body.status, 'partially_refunded');
});

test('a reused refresh token is refused with refresh_token_reused', async () => {
  const session = (await call('POST', '/auth/login', { body: { email: 'alex@shop.test', password: 'customer-password' } })).body;
  const rotated = await call('POST', '/auth/refresh', { body: { refreshToken: session.refreshToken } });
  assert.equal(rotated.status, 200);
  const reused = await call('POST', '/auth/refresh', { body: { refreshToken: session.refreshToken } });
  assert.equal(reused.status, 401);
  assert.equal(reused.body.error, 'refresh_token_reused');
  const after = await call('POST', '/auth/refresh', { body: { refreshToken: rotated.body.refreshToken } });
  assert.equal(after.status, 401);
});

test('an admin releases a held order over HTTP; customers may not', async () => {
  const customer = await login('alex@shop.test', 'customer-password');
  const admin = await login('admin@shop.test', 'admin-password');
  const order = await call('POST', '/orders', { token: customer, body: { items: [{ sku: 'TV-65', unitPriceCents: 90000, quantity: 1 }] } });
  await call('POST', '/payments', { token: customer, body: { orderId: order.body.id } });
  assert.equal((await call('GET', `/orders/${order.body.id}`, { token: customer })).body.status, 'on_hold');

  assert.equal((await call('POST', `/orders/${order.body.id}/release`, { token: customer })).status, 403);
  const ship = await call('POST', `/orders/${order.body.id}/ship`, { token: admin, body: { trackingNumber: 'T-1' } });
  assert.equal(ship.status, 409);
  const released = await call('POST', `/orders/${order.body.id}/release`, { token: admin });
  assert.equal(released.status, 200);
  assert.equal(released.body.status, 'paid');
});

test('cancelling a paid order over HTTP refunds it', async () => {
  const customer = await login('alex@shop.test', 'customer-password');
  const admin = await login('admin@shop.test', 'admin-password');
  const order = await call('POST', '/orders', { token: customer, body: { items: ITEMS } });
  await call('POST', '/payments', { token: customer, body: { orderId: order.body.id } });
  const cancelled = await call('POST', `/orders/${order.body.id}/cancel`, { token: customer, body: { reason: 'too late' } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  const seen = await call('GET', `/orders/${order.body.id}`, { token: admin });
  assert.ok(seen.body.history.some((h) => h.event === 'refund'));
});

test('errors come back as JSON with a code', async () => {
  assert.deepEqual((await call('GET', '/orders/ord_x')).body.error, 'unauthorized');
  const token = await login('alex@shop.test', 'customer-password');
  const missing = await call('GET', '/orders/ord_missing', { token });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'not_found');
  assert.equal((await call('GET', '/nope')).status, 404);
});
