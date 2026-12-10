import type { MiddlewareHandler } from 'hono';
import type { AppVariables, Env } from '../types';
import { RelayNestError } from '../utils/errors';

/**
 * Strict deny-by-default CORS posture for mobile-first private gateway.
 * Never emits Access-Control-Allow-Origin: * and blocks browser CORS preflight.
 */
export const corsMiddleware: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    throw new RelayNestError({
      httpStatus: 403,
      code: 'forbidden',
      message: 'Browser CORS preflight is disabled on RelayNest.',
      type: 'permission_error',
      retryable: false,
    });
  }
  await next();
};
