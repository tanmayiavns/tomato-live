import Fastify from 'fastify';
import { buildApp } from './buildApp.js';
import { config } from './config.js';

const app = await buildApp(Fastify({ logger: true }));
await app.listen({ port: config.port, host: '0.0.0.0' });
