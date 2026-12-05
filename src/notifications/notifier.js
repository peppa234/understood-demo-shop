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

// Sends notifications with retries. Messages that still fail go to a dead-letter list for
// someone to inspect, instead of being lost or blocking the caller.
export function createNotifier({ channel, getUser, clock = systemClock, retry = {} }) {
  const deadLetters = [];

  async function notify(userId, type, data) {
    const user = getUser(userId);
    if (!user) return { status: 'skipped', reason: 'unknown_user' };
    const message = { to: user.email, type, ...render(type, data) };
    try {
      const { attempts } = await withRetry(() => channel.send(message), retry);
      return { status: 'sent', attempts };
    } catch (err) {
      deadLetters.push({ message, error: err.message, attempts: err.attempts, failedAt: clock.now() });
      return { status: 'dead_lettered', attempts: err.attempts };
    }
  }

  // Wire domain events to customer messages.
  function subscribe(bus) {
    bus.on('order.paid', ({ order }) => notify(order.userId, 'order_paid', { order }));
    bus.on('order.shipped', ({ order }) => notify(order.userId, 'order_shipped', { order }));
    bus.on('order.cancelled', ({ order, reason }) => notify(order.userId, 'order_cancelled', { order, reason }));
    bus.on('payment.refunded', ({ order, amountCents }) =>
      notify(order.userId, 'refund_issued', { order, amountCents }));
  }

  return { notify, subscribe, deadLetters };
}
