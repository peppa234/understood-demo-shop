import { systemClock } from '../shared/runtime.js';
import { withRetry } from './retry.js';
import { render } from './templates.js';

export class ChannelError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

// Stand-in for an email provider: records what was sent, can fail on demand.
export class FakeEmailChannel {
  sent = [];
  #failures = [];

  failNext(times = 1, { retryable = true } = {}) {
    for (let i = 0; i < times; i += 1) this.#failures.push(new ChannelError('email provider error', { retryable }));
  }

  async send(message) {
    const failure = this.#failures.shift();
    if (failure) throw failure;
    this.sent.push(message);
  }
}

// How long a sent message is remembered for deduplication.
export const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;

// One key per customer-facing event: refund events by refund id (each partial refund is its own
// event), order events by order id. Messages without either are never deduplicated.
export function dedupKey(type, data = {}) {
  if (data.refundId) return `${type}:${data.refundId}`;
  if (data.order?.id) return `${type}:${data.order.id}`;
  return null;
}

// Sends notifications with retries. Messages that still fail go to a dead-letter list for
// someone to inspect, instead of being lost or blocking the caller. A message already sent for
// the same event in the last 24 hours is skipped, so a repeated event never emails twice.
export function createNotifier({ channel, getUser, clock = systemClock, retry = {} }) {
  const deadLetters = [];
  const sentAt = new Map(); // dedup key -> when it was sent
  const inFlight = new Map(); // dedup key -> promise of the send in progress

  function forgetExpired() {
    const now = clock.now();
    for (const [key, at] of sentAt) {
      if (now - at >= DEDUP_TTL_MS) sentAt.delete(key);
    }
  }

  async function deliver(user, type, data) {
    const message = { to: user.email, type, ...render(type, data) };
    try {
      const { attempts } = await withRetry(() => channel.send(message), retry);
      return { status: 'sent', attempts };
    } catch (err) {
      deadLetters.push({ message, error: err.message, attempts: err.attempts, failedAt: clock.now() });
      return { status: 'dead_lettered', attempts: err.attempts };
    }
  }

  async function notify(userId, type, data) {
    const user = getUser(userId);
    if (!user) return { status: 'skipped', reason: 'unknown_user' };
    const key = dedupKey(type, data);
    if (!key) return deliver(user, type, data);

    forgetExpired();
    // The same event arriving while its first copy is still being sent waits for that send.
    if (inFlight.has(key) && (await inFlight.get(key)).status === 'sent') return { status: 'duplicate' };
    if (sentAt.has(key)) return { status: 'duplicate' };

    const sending = deliver(user, type, data);
    inFlight.set(key, sending);
    try {
      const result = await sending;
      // Only a delivered message counts: a dead-lettered one may be retried by a later event.
      if (result.status === 'sent') sentAt.set(key, clock.now());
      return result;
    } finally {
      if (inFlight.get(key) === sending) inFlight.delete(key);
    }
  }

  // Wire domain events to customer messages.
  function subscribe(bus) {
    bus.on('order.paid', ({ order }) => notify(order.userId, 'order_paid', { order }));
    bus.on('order.shipped', ({ order }) => notify(order.userId, 'order_shipped', { order }));
    bus.on('order.cancelled', ({ order, reason, refundedCents }) =>
      notify(order.userId, 'order_cancelled', { order, reason, refundedCents }));
    // A refund made while cancelling is announced in the cancellation email instead.
    bus.on('payment.refunded', ({ order, amountCents, refundId, forCancellation }) =>
      (forCancellation ? undefined : notify(order.userId, 'refund_issued', { order, amountCents, refundId })));
  }

  return { notify, subscribe, deadLetters };
}
