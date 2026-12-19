import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError, unauthorized } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';

export const ACCESS_TTL_MS = 15 * 60 * 1000;
export const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Tolerate small clock differences between the servers that issue and verify tokens.
export const CLOCK_SKEW_MS = 30 * 1000;

// Access tokens: base64url(JSON payload) + "." + HMAC-SHA256 signature. Stateless.
export function createAccessTokens({ secret, clock = systemClock, ttlMs = ACCESS_TTL_MS }) {
  if (!secret || secret.length < 32) throw new Error('Token secret must be at least 32 characters');
  const sign = (body) => createHmac('sha256', secret).update(body).digest('base64url');

  function issue(user) {
    const now = clock.now();
    const payload = { sub: user.id, role: user.role, iat: now, exp: now + ttlMs };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${sign(body)}`;
  }

  function verify(token) {
    const [body, signature, extra] = String(token ?? '').split('.');
    if (!body || !signature || extra !== undefined) throw unauthorized('Malformed token');

    const expected = Buffer.from(sign(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw unauthorized('Invalid token signature');
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      throw unauthorized('Malformed token');
    }
    const now = clock.now();
    if (payload.iat > now + CLOCK_SKEW_MS) throw unauthorized('Token issued in the future');
    if (now >= payload.exp + CLOCK_SKEW_MS) throw unauthorized('Token expired');
    return payload;
  }

  return { issue, verify };
}

// Refresh tokens: opaque random strings kept server-side. Each use rotates the token:
// the old one is revoked and a new one is issued in the same family (one family per login).
// A revoked token presented again means two parties hold a copy, so the whole family is
// revoked and both have to log in again (OAuth 2.0 refresh token reuse detection).
export function createRefreshTokens({ clock = systemClock, ttlMs = REFRESH_TTL_MS } = {}) {
  const tokens = new Map(); // token -> { userId, familyId, expiresAt, revoked }

  // Without a familyId this starts a new family: call it that way only at login.
  function issue(userId, familyId = newId('fam')) {
    const token = randomBytes(32).toString('base64url');
    tokens.set(token, { userId, familyId, expiresAt: clock.now() + ttlMs, revoked: false });
    return token;
  }

  function revokeFamily(familyId) {
    for (const record of tokens.values()) {
      if (record.familyId === familyId) record.revoked = true;
    }
  }

  function rotate(token) {
    const record = tokens.get(token);
    if (!record) throw unauthorized('Invalid refresh token');
    // Expiry is checked first: an old token that simply ran out is not treated as reuse.
    if (clock.now() >= record.expiresAt) {
      tokens.delete(token);
      throw unauthorized('Refresh token expired');
    }
    if (record.revoked) {
      revokeFamily(record.familyId);
      throw new AppError(401, 'refresh_token_reused', 'Refresh token was already used; please log in again');
    }
    record.revoked = true;
    return { userId: record.userId, refreshToken: issue(record.userId, record.familyId) };
  }

  function revokeAllFor(userId) {
    for (const record of tokens.values()) {
      if (record.userId === userId) record.revoked = true;
    }
  }

  return { issue, rotate, revokeAllFor, revokeFamily };
}
