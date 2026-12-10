import type { MiddlewareHandler } from 'hono';
import type { AppVariables, Env } from '../types';
import { nowMs } from '../utils/time';

/**
 * Generates a unique request id (`req_<uuid>`) and echoes `X-Request-Id` on every response.
 */
export const requestIdMiddleware: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  const requestId = `req_${crypto.randomUUID()}`;
  c.set('requestId', requestId);
  c.set('requestStartMs', nowMs());
  await next();
  c.header('x-request-id', requestId);
};
