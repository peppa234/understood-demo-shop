import { forbidden, unauthorized } from '../shared/errors.js';

export function requireAuth(accessTokens) {
  return (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) return next(unauthorized());
    try {
      const payload = accessTokens.verify(token);
      req.user = { id: payload.sub, role: payload.role };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(role) {
  return (req, _res, next) => (req.user?.role === role ? next() : next(forbidden(`Requires role ${role}`)));
}
