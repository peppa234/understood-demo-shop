import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShop, instantRetry, ITEMS } from '../../test/helpers.js';
import { ChannelError, FakeEmailChannel, createNotifier } from './notifier.js';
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
