# Understood demo shop

A small Node/Express shop API with four modules. Coding agents (Claude, Cursor, Copilot) open pull requests here, and Understood (a Forge app for Jira) turns each merged agent-written pull request into short comprehension checks in Jira.

Everything is in memory: no database, a fake card provider and a fake email channel. That keeps the repo small, while the logic in each module (money, state, security, retries) is realistic enough that agent-written changes are worth asking questions about.

## Run

```bash
npm install
npm test            # node --test, no extra test libraries
npm start           # http://localhost:3000 (set AUTH_SECRET to keep tokens across restarts)
```

Demo accounts created on start: `admin@shop.test` / `admin-password` and `alex@shop.test` / `customer-password`.

## Modules

| Module | Files | What it does |
| --- | --- | --- |
| `src/payments/` | `provider.js`, `payments-service.js`, `refunds.js` | Captures the order total through a card provider with an idempotency key. Partial and full refunds, validated against what is left. The order becomes `refunded` when the full amount is returned. |
| `src/auth/` | `tokens.js`, `passwords.js`, `auth-service.js`, `middleware.js` | HMAC-signed access tokens (15 minutes, 30 seconds of clock skew allowed), rotating refresh tokens (7 days), scrypt password hashes, lockout after 5 failed logins in 15 minutes, role checks. |
| `src/orders/` | `state-machine.js`, `pricing.js`, `orders-service.js` | The order state machine (`pending → paid → shipped → delivered`, plus `cancelled` and `refunded`), pricing with discount codes and 20% tax in whole cents, and ownership checks. |
| `src/notifications/` | `retry.js`, `notifier.js`, `templates.js` | Customer emails for domain events. Exponential backoff with full jitter, no retries on permanent errors, and a dead-letter list for messages that keep failing. |

Modules talk through a small event bus (`src/shared/runtime.js`): `order.paid`, `order.shipped`, `order.cancelled` and `payment.refunded`. Each module's tests sit next to its code (`src/<module>/*.test.js`). `test/api.test.js` runs the whole flow over HTTP.

## API

| Method | Path | Who | |
| --- | --- | --- | --- |
| POST | `/auth/login` | anyone | `{ email, password }` → access + refresh token |
| POST | `/auth/refresh` | anyone | `{ refreshToken }` → new pair (the old refresh token stops working) |
| POST | `/orders` | customer | `{ items: [{ sku, unitPriceCents, quantity }], discountCode? }` |
| GET | `/orders/:id` | owner or admin | |
| POST | `/orders/:id/cancel` | owner (before shipping) or admin | `{ reason? }` |
| POST | `/orders/:id/ship` | admin | `{ trackingNumber }` |
| POST | `/orders/:id/deliver` | admin | |
| POST | `/payments` | owner | `{ orderId }`: charges the order total |
| POST | `/payments/:id/refunds` | admin | `{ amountCents, reason }` |

## Agent tasks

`docs/agent-tasks.md` lists six tasks written as Jira issues, for coding agents to pick up. Put the Jira key in the branch name or pull request title (for example `claude/SHOP-12-refund-race`) so Understood can link the pull request to its issue.

## Understood integration

`.github/workflows/understood.yml` runs when a pull request is merged. `.github/scripts/send-to-understood.mjs` (Node built-ins only) collects the PR details, changed files, commit messages and a 12,000-character diff excerpt, signs them with HMAC-SHA256 and posts them to the Understood web trigger. It needs two repository secrets:

| Secret | Value |
| --- | --- |
| `UNDERSTOOD_WEBTRIGGER_URL` | the URL from `forge webtrigger create -f ingest-pr ...` |
| `UNDERSTOOD_SECRET` | the same value as the Forge variable `UNDERSTOOD_SECRET` |
