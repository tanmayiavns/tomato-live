import type { FastifyError, FastifyInstance } from 'fastify';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const body = (code: string, message: string, details: unknown = null) => ({ error: { code, message, details } });

export function registerErrors(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send(body(err.code, err.message));
    if (err.validation) return reply.code(400).send(body('VALIDATION_ERROR', err.message, err.validation));
    const status = err.statusCode ?? 500;
    if (status < 500) return reply.code(status).send(body(err.code ?? 'BAD_REQUEST', err.message));
    req.log.error(err);
    return reply.code(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(body('NOT_FOUND', 'Route not found')));
}
