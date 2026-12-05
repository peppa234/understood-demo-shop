import { AppError, unauthorized } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';
import { hashPassword, verifyPassword } from './passwords.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;

export function createAuthService({ accessTokens, refreshTokens, clock = systemClock }) {
  const usersByEmail = new Map();
  const usersById = new Map();
  const failures = new Map(); // email -> { count, firstAt }

  async function addUser({ email, password, role = 'customer', name }) {
    const key = email.trim().toLowerCase();
    if (usersByEmail.has(key)) throw new AppError(409, 'email_taken', 'Email already registered');
    const user = { id: newId('usr'), email: key, name, role, passwordHash: await hashPassword(password) };
    usersByEmail.set(key, user);
    usersById.set(user.id, user);
    return publicUser(user);
  }

  function isLocked(key) {
    const record = failures.get(key);
    if (!record) return false;
    if (clock.now() - record.firstAt >= LOCKOUT_MS) {
      failures.delete(key); // window over: start counting again
      return false;
    }
    return record.count >= MAX_FAILED_LOGINS;
  }

  function recordFailure(key) {
    const record = failures.get(key) ?? { count: 0, firstAt: clock.now() };
    record.count += 1;
    failures.set(key, record);
  }

  async function login(email, password) {
    const key = String(email ?? '').trim().toLowerCase();
    if (isLocked(key)) throw new AppError(429, 'locked', 'Too many failed attempts, try again later');

    const user = usersByEmail.get(key);
    // Always run the hash check so response time does not reveal whether the email exists.
    const ok = await verifyPassword(password, user?.passwordHash ?? 'scrypt$00$00');
    if (!user || !ok) {
      recordFailure(key);
      throw unauthorized('Invalid email or password');
    }
    failures.delete(key);
    return { accessToken: accessTokens.issue(user), refreshToken: refreshTokens.issue(user.id) };
  }

  function refresh(refreshToken) {
    const { userId, refreshToken: next } = refreshTokens.rotate(refreshToken);
    const user = usersById.get(userId);
    if (!user) throw unauthorized('User no longer exists');
    return { accessToken: accessTokens.issue(user), refreshToken: next };
  }

  const getUser = (id) => {
    const user = usersById.get(id);
    return user ? publicUser(user) : null;
  };

  return { addUser, login, refresh, getUser };
}

function publicUser({ id, email, name, role }) {
  return { id, email, name, role };
}
