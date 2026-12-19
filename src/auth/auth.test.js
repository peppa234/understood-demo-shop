import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, fakeClock, TEST_SECRET } from '../../test/helpers.js';
import { LOCKOUT_MS, MAX_FAILED_LOGINS } from './auth-service.js';
import { ACCESS_TTL_MS, CLOCK_SKEW_MS, REFRESH_TTL_MS, createAccessTokens } from './tokens.js';

test('access token round-trips and carries the role', () => {
  const tokens = createAccessTokens({ secret: TEST_SECRET, clock: fakeClock() });
  const payload = tokens.verify(tokens.issue({ id: 'usr_1', role: 'admin' }));
  assert.equal(payload.sub, 'usr_1');
  assert.equal(payload.role, 'admin');
});

test('access token expires after the TTL plus clock skew', () => {
  const clock = fakeClock();
  const tokens = createAccessTokens({ secret: TEST_SECRET, clock });
  const token = tokens.issue({ id: 'usr_1', role: 'customer' });
  clock.advance(ACCESS_TTL_MS + CLOCK_SKEW_MS - 1);
  assert.ok(tokens.verify(token));
  clock.advance(1);
  assert.throws(() => tokens.verify(token), /expired/);
});

test('tampered or foreign tokens are rejected', () => {
  const tokens = createAccessTokens({ secret: TEST_SECRET, clock: fakeClock() });
  const [body, sig] = tokens.issue({ id: 'usr_1', role: 'customer' }).split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'usr_1', role: 'admin', iat: 0, exp: Infinity })).toString('base64url');
  assert.throws(() => tokens.verify(`${forged}.${sig}`), /signature/);
  const other = createAccessTokens({ secret: 'another-secret-that-is-32-characters!!', clock: fakeClock() });
  assert.throws(() => other.verify(`${body}.${sig}`), /signature/);
  assert.throws(() => tokens.verify('not-a-token'), /Malformed/);
});

test('login locks the account after repeated failures, then unlocks', async () => {
  const { services, clock } = await buildShop();
  for (let i = 0; i < MAX_FAILED_LOGINS; i += 1) {
    await assert.rejects(services.auth.login('alex@shop.test', 'wrong-password'), /Invalid/);
  }
  await assert.rejects(services.auth.login('alex@shop.test', 'customer-password'), /Too many/);
  clock.advance(LOCKOUT_MS);
  const session = await services.auth.login('ALEX@shop.test', 'customer-password');
  assert.ok(session.accessToken && session.refreshToken);
});

test('refresh rotates the token and the old one stops working', async () => {
  const { services } = await buildShop();
  const first = await services.auth.login('alex@shop.test', 'customer-password');
  const second = services.auth.refresh(first.refreshToken);
  assert.notEqual(second.refreshToken, first.refreshToken);
  assert.throws(() => services.auth.refresh(first.refreshToken), (err) => err.code === 'refresh_token_reused');
});

test('reusing a rotated refresh token revokes the whole session', async () => {
  const { services } = await buildShop();
  const first = await services.auth.login('alex@shop.test', 'customer-password');
  const second = services.auth.refresh(first.refreshToken);
  const third = services.auth.refresh(second.refreshToken);

  assert.throws(() => services.auth.refresh(first.refreshToken),
    (err) => err.status === 401 && err.code === 'refresh_token_reused');
  // The newest token of that session stops working too, so whoever holds it must log in again.
  assert.throws(() => services.auth.refresh(third.refreshToken), (err) => err.status === 401);
});

test('reuse in one session leaves the user\'s other sessions alone', async () => {
  const { services } = await buildShop();
  const laptop = await services.auth.login('alex@shop.test', 'customer-password');
  const phone = await services.auth.login('alex@shop.test', 'customer-password');
  services.auth.refresh(laptop.refreshToken);
  assert.throws(() => services.auth.refresh(laptop.refreshToken), (err) => err.code === 'refresh_token_reused');

  const next = services.auth.refresh(phone.refreshToken);
  assert.ok(next.accessToken && next.refreshToken);
});

test('an expired refresh token is reported as expired, not as reuse', async () => {
  const { services, clock } = await buildShop();
  const first = await services.auth.login('alex@shop.test', 'customer-password');
  const second = services.auth.refresh(first.refreshToken);
  clock.advance(REFRESH_TTL_MS);
  // Both the rotated token and the current one have run out.
  assert.throws(() => services.auth.refresh(first.refreshToken), (err) => err.code === 'unauthorized' && /expired/.test(err.message));
  assert.throws(() => services.auth.refresh(second.refreshToken), (err) => err.code === 'unauthorized' && /expired/.test(err.message));
});
