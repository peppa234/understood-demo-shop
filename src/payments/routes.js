import { Router } from 'express';
import { requireRole } from '../auth/middleware.js';
import { badRequest } from '../shared/errors.js';

export function paymentRoutes({ payments, refunds }) {
  const router = Router();

  router.post('/', async (req, res) => {
    const { orderId } = req.body ?? {};
    if (!orderId) throw badRequest('missing_order', 'orderId is required');
    res.status(201).json(await payments.capture(req.user, orderId));
  });

  router.post('/:id/refunds', requireRole('admin'), async (req, res) => {
    const { amountCents, reason } = req.body ?? {};
    res.status(201).json(await refunds.refund(req.params.id, { amountCents, reason }, req.user.id));
  });

  return router;
}
