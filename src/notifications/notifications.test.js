import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, fakeClock, instantRetry, ITEMS } from '../../test/helpers.js';
import { ChannelError, DEDUP_TTL_MS, FakeEmailChannel, createNotifier, dedupKey } from './notifier.js';
import { backoffDelay, withRetry } from './retry.js';

test('backoff grows exponentially and is capped', () => {
  const config = { baseDelayMs: 200, maxDelayMs: 5000 };
  const almostOne = () => 0.999999;
  assert.equal(backoffDelay(0, config, almostOne), 199);
  assert.equal(backoffDelay(3, config, almostOne), 1599);
  assert.equal(backoffDelay(10, config, almostOne), 4999);
  assert.equal(backoffDelay(10, config, () => 0), 0);
});

test('withRetry recovers from transient failures', async () => {
  let calls = 0;
  const { result, attempts } = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw new ChannelError('busy');
    return 'ok';
  }, instantRetry);
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
});

test('withRetry stops at once on a non-retryable error', async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => {
    calls += 1;
    throw new ChannelError('bad address', { retryable: false });
  }, instantRetry), (err) => err.attempts === 1);
  assert.equal(calls, 1);
});

test('messages that keep failing are dead-lettered', async () => {
  const channel = new FakeEmailChannel();
  const notifier = createNotifier({
    channel,
    getUser: () => ({ email: 'alex@shop.test' }),
    retry: { ...instantRetry, maxAttempts: 3 },
  });
  channel.failNext(3);
  const order = { id: 'ord_1', totalCents: 1000 };
  assert.deepEqual(await notifier.notify('usr_1', 'order_paid', { order }), { status: 'dead_lettered', attempts: 3 });
  assert.equal(notifier.deadLetters.length, 1);
  assert.equal(channel.sent.length, 0);
});

test('paying and refunding an order emails the customer', async () => {
  const channel = new FakeEmailChannel();
  const { services, customer, admin } = await buildShop({ channel });
  const order = services.orders.create(customer.id, ITEMS);
  channel.failNext(1); // the first attempt fails, the retry succeeds
  const payment = await services.payments.capture(customer, order.id);
  await services.refunds.refund(payment.id, { amountCents: 500, reason: 'damaged' }, admin.id);
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_paid', 'refund_issued']);
  assert.match(channel.sent[1].body, /€5\.00/);
  assert.equal(channel.sent[0].to, 'alex@shop.test');
});

function notifierWithClock(retry = instantRetry) {
  const channel = new FakeEmailChannel();
  const clock = fakeClock();
  const notifier = createNotifier({ channel, getUser: () => ({ email: 'alex@shop.test' }), clock, retry });
  return { channel, clock, notifier };
}

const order = { id: 'ord_1', totalCents: 1000 };

test('deduplication keys: refund events by refund id, order events by order id', () => {
  assert.equal(dedupKey('order_paid', { order }), 'order_paid:ord_1');
  assert.equal(dedupKey('refund_issued', { order, refundId: 're_1', amountCents: 5 }), 'refund_issued:re_1');
  assert.equal(dedupKey('order_paid', {}), null);
});

test('the same event twice sends one email', async () => {
  const { channel, notifier } = notifierWithClock();
  assert.equal((await notifier.notify('usr_1', 'order_paid', { order })).status, 'sent');
  assert.deepEqual(await notifier.notify('usr_1', 'order_paid', { order }), { status: 'duplicate' });
  assert.equal(channel.sent.length, 1);
  assert.equal(notifier.deadLetters.length, 0);
});

test('duplicates arriving at the same time still send once', async () => {
  const { channel, notifier } = notifierWithClock();
  const results = await Promise.all([1, 2].map(() => notifier.notify('usr_1', 'order_paid', { order })));
  assert.deepEqual(results.map((r) => r.status).sort(), ['duplicate', 'sent']);
  assert.equal(channel.sent.length, 1);
});

test('a dead-lettered message is not marked as sent, so a retried event can deliver it', async () => {
  const { channel, notifier } = notifierWithClock({ ...instantRetry, maxAttempts: 2 });
  channel.failNext(2);
  assert.equal((await notifier.notify('usr_1', 'order_paid', { order })).status, 'dead_lettered');
  assert.equal((await notifier.notify('usr_1', 'order_paid', { order })).status, 'sent');
  assert.equal(channel.sent.length, 1);
});

test('keys expire after 24 hours', async () => {
  const { channel, clock, notifier } = notifierWithClock();
  await notifier.notify('usr_1', 'order_paid', { order });
  clock.advance(DEDUP_TTL_MS - 1);
  assert.equal((await notifier.notify('usr_1', 'order_paid', { order })).status, 'duplicate');
  clock.advance(1);
  assert.equal((await notifier.notify('usr_1', 'order_paid', { order })).status, 'sent');
  assert.equal(channel.sent.length, 2);
});

test('two partial refunds on one order send two emails', async () => {
  const channel = new FakeEmailChannel();
  const { services, customer, admin } = await buildShop({ channel });
  const placed = services.orders.create(customer.id, ITEMS);
  const payment = await services.payments.capture(customer, placed.id);
  await services.refunds.refund(payment.id, { amountCents: 300, reason: 'damaged' }, admin.id);
  await services.refunds.refund(payment.id, { amountCents: 300, reason: 'damaged' }, admin.id);
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_paid', 'refund_issued', 'refund_issued']);
});

test('a repeated domain event does not email the customer again', async () => {
  const channel = new FakeEmailChannel();
  const { services, customer } = await buildShop({ channel });
  const placed = services.orders.create(customer.id, ITEMS);
  await services.payments.capture(customer, placed.id);
  await services.bus.emit('order.paid', { order: services.orders.get(placed.id) });
  assert.deepEqual(channel.sent.map((m) => m.type), ['order_paid']);
});
