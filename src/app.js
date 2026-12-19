import express from 'express';
import { requireAuth } from './auth/middleware.js';
import { createAuthService } from './auth/auth-service.js';
import { authRoutes } from './auth/routes.js';
import { createAccessTokens, createRefreshTokens } from './auth/tokens.js';
import { FakeEmailChannel, createNotifier } from './notifications/notifier.js';
import { createCancellationService } from './orders/cancellation.js';
import { createOrdersService } from './orders/orders-service.js';
import { orderRoutes } from './orders/routes.js';
import { createPaymentsService } from './payments/payments-service.js';
import { FakePaymentProvider } from './payments/provider.js';
import { createRefundsService } from './payments/refunds.js';
import { paymentRoutes } from './payments/routes.js';
import { AppError } from './shared/errors.js';
import { EventBus, systemClock } from './shared/runtime.js';

// Builds the services and the Express app. Tests pass their own clock, provider and channel.
export function createShop({
  secret,
  clock = systemClock,
  provider = new FakePaymentProvider(),
  channel = new FakeEmailChannel(),
  retry,
} = {}) {
  const bus = new EventBus();
  const accessTokens = createAccessTokens({ secret, clock });
  const refreshTokens = createRefreshTokens({ clock });
  const auth = createAuthService({ accessTokens, refreshTokens, clock });
  const orders = createOrdersService({ bus, clock });
  const payments = createPaymentsService({ provider, orders, clock, retry });
  const refunds = createRefundsService({ provider, payments, orders, bus, clock });
  const cancellation = createCancellationService({ orders, payments, refunds });
  const notifier = createNotifier({ channel, getUser: auth.getUser, clock, retry });
  notifier.subscribe(bus);

  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/auth', authRoutes({ auth }));
  app.use('/orders', requireAuth(accessTokens), orderRoutes({ orders, cancellation }));
  app.use('/payments', requireAuth(accessTokens), paymentRoutes({ payments, refunds }));

  app.use((_req, _res, next) => next(new AppError(404, 'not_found', 'Route not found')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err instanceof AppError ? err.status : (err.status ?? 500);
    if (status >= 500) console.error(err);
    res.status(status).json({
      error: err instanceof AppError ? err.code : 'internal_error',
      message: status >= 500 && !(err instanceof AppError) ? 'Something went wrong' : err.message,
    });
  });

  return { app, services: { auth, orders, payments, refunds, cancellation, notifier, bus } };
}
