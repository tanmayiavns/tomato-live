import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { authRoutes } from './auth.js';
import { config } from './config.js';
import { registerErrors } from './errors.js';
import { evalRoutes } from './eval.js';
import { db, redis } from './store.js';

export async function buildApp() {
  const app = Fastify({ logger: true });
  registerErrors(app);
  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '12h' } });
  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live', version: '0.1.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  } });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/health', async () => {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { status: 'ok' };
  });
  await app.register(authRoutes);
  if (config.evalHooks) await app.register(evalRoutes);
  return app;
}
