import Fastify from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from './buildApp.js';

// Vercel entry point. It must import fastify itself and export a request handler.
const app = Fastify({ logger: true, trustProxy: true }) // behind Vercel's proxy: use the real client address;
const ready = buildApp(app).then(() => app.ready());

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  await ready;
  app.server.emit('request', req, res);
}
