import { createShop } from '../src/app.js';

export const TEST_SECRET = 'test-secret-that-is-at-least-32-characters';

export function fakeClock(start = Date.UTC(2026, 11, 1)) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

// No real waiting in tests.
export const instantRetry = { sleep: async () => {}, random: () => 0.5 };

export async function buildShop(overrides = {}) {
  const clock = overrides.clock ?? fakeClock();
  const shop = createShop({ secret: TEST_SECRET, clock, retry: instantRetry, ...overrides });
  const { auth } = shop.services;
  const admin = await auth.addUser({ email: 'admin@shop.test', password: 'admin-password', role: 'admin', name: 'Admin' });
  const customer = await auth.addUser({ email: 'alex@shop.test', password: 'customer-password', name: 'Alex' });
  return { ...shop, clock, admin, customer };
}

export const ITEMS = [
  { sku: 'MUG-01', unitPriceCents: 1250, quantity: 2 },
  { sku: 'TEE-M', unitPriceCents: 1999, quantity: 1 },
];
