import { randomBytes } from 'node:crypto';
import { createShop } from './app.js';

const secret = process.env.AUTH_SECRET ?? randomBytes(32).toString('hex');
if (!process.env.AUTH_SECRET) console.warn('AUTH_SECRET not set: using a random secret (tokens reset on restart)');

const { app, services } = createShop({ secret });

// Demo accounts for local use only.
await services.auth.addUser({ email: 'admin@shop.test', password: 'admin-password', role: 'admin', name: 'Admin' });
await services.auth.addUser({ email: 'alex@shop.test', password: 'customer-password', name: 'Alex' });

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Shop API listening on http://localhost:${port}`));
