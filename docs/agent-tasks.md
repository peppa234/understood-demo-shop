# Agent tasks

Six tasks for coding agents, written as Jira issues. Create each one in Jira, assign it to a coding agent, and make sure the branch or pull request title includes the issue key (for example `claude/SHOP-12-refund-race`).

| # | Title | Component | Size |
| --- | --- | --- | --- |
| 1 | Concurrent refunds lose updates on the payment record | payments | S |
| 2 | Retry transient provider errors when capturing a payment | payments | M |
| 3 | Detect refresh-token reuse and revoke the session | auth | M |
| 4 | Hold high-value orders for fraud review before shipping | orders | M |
| 5 | Never email a customer twice for the same event | notifications | S |
| 6 | Cancelling a paid order must refund the customer | orders, payments, notifications | L |

---

## 1. Concurrent refunds lose updates on the payment record

**Type:** Bug · **Component:** payments · **Priority:** High

**Description**
When two refunds for the same payment run at the same time (for example, two support agents clicking "Refund" together), both pass validation against the same snapshot of the payment. The provider refunds both amounts, but the second write overwrites the first. With a payment of €48.59, refunds of €3.00 and €4.00 sent together return €7.00 to the card, while the payment record shows €4.00 refunded and a single refund entry. Our books and the provider's no longer agree, and the "remaining" amount check can let us refund more than was captured.

**Acceptance criteria**
- Refunds for the same payment are processed one at a time: a second refund waits for the first to finish, then validates against the updated amounts.
- Refunds for different payments still run in parallel.
- After any mix of concurrent refunds, `refundedCents` equals the sum of the `refunds` entries and the provider's refunded total.
- A refund that would exceed the remaining amount after the earlier one finishes is rejected with `409 amount_too_large`.
- A test fires two refunds with `Promise.all` and checks the final record.

**Why**
Finance reconciles our refund records against the provider's payouts every month. Last quarter a double-click caused a mismatch that took two days to trace. Refund records must be trustworthy.

---

## 2. Retry transient provider errors when capturing a payment

**Type:** Story · **Component:** payments · **Priority:** Medium

**Description**
When the card provider returns a temporary error (timeout or 503) during capture, we fail the payment at once and the customer sees "Payment provider error". Most of these succeed a second later. Capture should retry transient errors with a short backoff, without ever charging the customer twice.

**Acceptance criteria**
- Capture retries provider errors marked `retryable` up to 3 attempts in total, with exponential backoff (base 200 ms, cap 2 s).
- Non-retryable errors (for example `card_declined`) fail at once, with no retry.
- Every attempt for the same order uses the same idempotency key, so a request that actually succeeded at the provider but timed out for us is never charged twice. A test proves only one charge exists after a retried capture.
- If all attempts fail, the order stays `pending` and the API returns `502 payment_failed`.
- Retry timing is injectable, so tests don't sleep.

**Why**
About 1.5% of checkouts fail on transient provider errors, and a third of those customers don't try again. That is lost revenue from a problem we can absorb. The idempotency key is what makes retrying safe.

---

## 3. Detect refresh-token reuse and revoke the session

**Type:** Story · **Component:** auth · **Priority:** High

**Description**
Refresh tokens rotate on every use, but if an old (already rotated) refresh token is presented again, we only answer "Invalid refresh token". Reuse of a rotated token is the classic sign that a token was stolen: either the attacker or the real user is holding a copy. Follow OAuth 2.0 security best practice: on reuse, revoke every refresh token in that login session (the token "family"), so both copies stop working and the user must log in again.

**Acceptance criteria**
- Each login starts a new token family, and rotated tokens stay in the same family.
- Presenting a rotated (revoked) token revokes all tokens in its family and returns `401` with code `refresh_token_reused`.
- Other sessions of the same user (other families) keep working.
- Expired tokens still return `Refresh token expired` and do not count as reuse.
- Tests cover normal rotation, reuse after rotation, and an unaffected second session.

**Why**
A security review flagged that a stolen refresh token gives an attacker 7 days of access, even after the real user refreshes. Reuse detection cuts that down to the next time the real user refreshes.

---

## 4. Hold high-value orders for fraud review before shipping

**Type:** Story · **Component:** orders · **Priority:** Medium

**Description**
Orders with a total above €1,000 should go to a new `on_hold` state after payment, instead of being shippable at once. An admin then either releases the order (back to `paid`) or cancels it. While an order is on hold, it cannot ship.

**Acceptance criteria**
- New state `on_hold`. Paying an order whose total exceeds 100,000 cents moves it `pending → paid → on_hold` automatically, with both moves in the history.
- Allowed moves from `on_hold`: `paid` (release, admin only) and `cancelled` (admin only). Shipping an on-hold order returns `409 invalid_transition`.
- New endpoints: `POST /orders/:id/release` and the existing cancel, both admin-only for on-hold orders. Customers cannot cancel an on-hold order themselves.
- The threshold is a named constant in one place.
- State-machine tests are updated, including that `on_hold` is not terminal.

**Why**
Chargebacks on large orders cost us the goods, the payment and a €15 fee. The fraud team wants to look at high-value orders before they leave the warehouse. €1,000 covers 0.4% of orders but 61% of chargeback losses.

---

## 5. Never email a customer twice for the same event

**Type:** Bug · **Component:** notifications · **Priority:** Medium

**Description**
If an event is published twice (a retried request, or a future at-least-once queue), the customer gets the same email twice. The notifier should skip a message it has already sent for the same event. Partial refunds are separate events and must each send their own email.

**Acceptance criteria**
- The notifier derives a deduplication key per message: the type plus the order id for order events, and the type plus the refund id for refund events.
- A message whose key was already sent is skipped and returns `{ status: 'duplicate' }`. It is not sent and not dead-lettered.
- A message that ended in dead letters is not marked as sent, so a later retry of the event can still deliver it.
- Two partial refunds on one order produce two emails.
- Keys expire after 24 hours (use the injected clock) so memory doesn't grow without limit.

**Why**
Customers who got two "Order confirmed" emails contacted support thinking they had been charged twice. Each of those tickets costs about €6 to handle.

---

## 6. Cancelling a paid order must refund the customer

**Type:** Bug · **Components:** orders, payments, notifications · **Priority:** Highest

**Description**
A customer can cancel an order after paying (before it ships), but today the order just moves to `cancelled` and the money stays captured. Refunds are also rejected for cancelled orders, so support has no way to return the money in the app. Cancelling a paid order must refund the remaining captured amount, then cancel the order, and the customer gets one email that covers both.

**Acceptance criteria**
- Cancelling a `paid` order refunds `amountCents - refundedCents` with reason `customer_request` before the order moves to `cancelled`.
- If the refund fails at the provider, the order stays `paid`, the API returns `502 refund_failed`, and nothing is half-done.
- Cancelling a `pending` order works as today (no payment, no refund).
- The customer receives a single `order_cancelled` email that states the refunded amount, not a separate `refund_issued` email.
- The payment ends as `refunded`, the order as `cancelled` (not `refunded`), and the order history shows both the refund and the cancellation.
- No circular imports between orders and payments: use the event bus or a small coordinating service.
- Tests cover the paid, pending and provider-failure cases.

**Why**
Fourteen customers last month cancelled before shipping and had to chase support for their money. Card schemes treat an unrefunded cancelled order as grounds for a chargeback, which costs us the €15 fee on top.
