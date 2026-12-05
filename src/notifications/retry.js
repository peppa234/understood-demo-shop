export const DEFAULT_RETRY = { maxAttempts: 4, baseDelayMs: 200, maxDelayMs: 5000 };

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Exponential backoff with "full jitter": wait a random time in [0, min(max, base * 2^attempt)).
// Jitter spreads retries out so many failing senders don't hit the provider at the same moment.
export function backoffDelay(attempt, { baseDelayMs, maxDelayMs }, random = Math.random) {
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(random() * cap);
}

// Errors are retryable unless they say otherwise (err.retryable === false), e.g. a bad address.
export const isRetryable = (err) => err?.retryable !== false;

export async function withRetry(fn, options = {}) {
  const { sleep = realSleep, random = Math.random, onRetry, ...rest } = options;
  const config = { ...DEFAULT_RETRY, ...rest };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { result: await fn(attempt), attempts: attempt + 1 };
    } catch (err) {
      if (!isRetryable(err) || attempt + 1 >= config.maxAttempts) {
        err.attempts = attempt + 1;
        throw err;
      }
      const delay = backoffDelay(attempt, config, random);
      onRetry?.({ attempt: attempt + 1, delay, error: err });
      await sleep(delay);
    }
  }
}
