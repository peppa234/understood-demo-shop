import { Router } from 'express';
import { badRequest } from '../shared/errors.js';

export function authRoutes({ auth }) {
  const router = Router();

  router.post('/login', async (req, res) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) throw badRequest('missing_credentials', 'email and password are required');
    res.json(await auth.login(email, password));
  });

  router.post('/refresh', (req, res) => {
    const { refreshToken } = req.body ?? {};
    if (!refreshToken) throw badRequest('missing_token', 'refreshToken is required');
    res.json(auth.refresh(refreshToken));
  });

  return router;
}
