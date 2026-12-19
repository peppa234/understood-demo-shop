import { Router } from 'express';
import { requireRole } from '../auth/middleware.js';
import { badRequest } from '../shared/errors.js';

export function orderRoutes({ orders, cancellation }) {
  const router = Router();

  router.post('/', (req, res) => {
    const { items, discountCode } = req.body ?? {};
    res.status(201).json(orders.create(req.user.id, items, discountCode));
  });

  router.get('/:id', (req, res) => {
    res.json(orders.getFor(req.user, req.params.id));
  });

  router.post('/:id/cancel', async (req, res) => {
    res.json(await cancellation.cancel(req.user, req.params.id, req.body?.reason));
  });

  router.post('/:id/release', requireRole('admin'), (req, res) => {
    res.json(orders.release(req.user, req.params.id));
  });

  router.post('/:id/ship', requireRole('admin'), async (req, res) => {
    const { trackingNumber } = req.body ?? {};
    if (!trackingNumber) throw badRequest('missing_tracking', 'trackingNumber is required');
    res.json(await orders.ship(req.params.id, trackingNumber, req.user.id));
  });

  router.post('/:id/deliver', requireRole('admin'), (req, res) => {
    res.json(orders.deliver(req.params.id));
  });

  return router;
}
