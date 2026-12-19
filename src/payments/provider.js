import { newId } from '../shared/runtime.js';

export class ProviderError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

// In-memory stand-in for a card payment provider (Stripe-like). Honors idempotency keys for
// charges, tracks refunded amounts per charge, and can be told to fail the next call.
export class FakePaymentProvider {
  #charges = new Map();
  #byIdempotencyKey = new Map();
  #failures = [];
  #timeoutAfterCharge = false;

  failNext(code = 'provider_unavailable', { retryable = true } = {}) {
    this.#failures.push(new ProviderError(code, `Provider failure: ${code}`, { retryable }));
  }

  // Test helper: the next charge goes through at the provider, but the caller gets a retryable
  // timeout, as when the response is lost on the way back.
  timeoutAfterNextCharge() {
    this.#timeoutAfterCharge = true;
  }

  #maybeFail() {
    const failure = this.#failures.shift();
    if (failure) throw failure;
  }

  async charge({ amountCents, currency = 'EUR', idempotencyKey }) {
    this.#maybeFail();
    if (idempotencyKey && this.#byIdempotencyKey.has(idempotencyKey)) {
      return this.#charges.get(this.#byIdempotencyKey.get(idempotencyKey));
    }
    const charge = { chargeId: newId('ch'), amountCents, currency, refundedCents: 0 };
    this.#charges.set(charge.chargeId, charge);
    if (idempotencyKey) this.#byIdempotencyKey.set(idempotencyKey, charge.chargeId);
    if (this.#timeoutAfterCharge) {
      this.#timeoutAfterCharge = false;
      throw new ProviderError('timeout', 'Provider did not answer in time', { retryable: true });
    }
    return charge;
  }

  async refund({ chargeId, amountCents }) {
    this.#maybeFail();
    const charge = this.#charges.get(chargeId);
    if (!charge) throw new ProviderError('no_such_charge', `Unknown charge ${chargeId}`);
    if (charge.refundedCents + amountCents > charge.amountCents) {
      throw new ProviderError('amount_too_large', 'Refund exceeds the charged amount');
    }
    charge.refundedCents += amountCents;
    return { refundId: newId('re'), chargeId, amountCents };
  }

  // Total refunded on a charge, so tests can compare our records with the provider's.
  refundedCents(chargeId) {
    return this.#charges.get(chargeId)?.refundedCents ?? 0;
  }

  chargeCount() {
    return this.#charges.size;
  }
}
