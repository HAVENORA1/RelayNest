import type { ErrorHandler } from 'hono';
import type { AppVariables, Env } from '../types';
import { buildErrorBody, RelayNestError } from '../utils/errors';
import { safeLog } from '../utils/redact';

/**
 * Normalizes thrown errors into safe RelayNest JSON envelopes without leaking secrets or stack traces.
 */
export const handleAppError: ErrorHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = (err, c) => {
  const requestId = c.get('requestId') ?? `req_${crypto.randomUUID()}`;
  c.header('x-request-id', requestId);

  const rl = c.get('rateLimitInfo');
  if (rl) {
    c.header('x-ratelimit-limit', String(rl.limit));
    c.header('x-ratelimit-remaining', String(rl.remaining));
    c.header('x-ratelimit-reset', String(rl.resetSeconds));
  }

  if (err instanceof RelayNestError) {
    if (err.retryAfterSeconds !== undefined) {
      c.header('retry-after', String(err.retryAfterSeconds));
    }
    return c.json(
      buildErrorBody(err, requestId),
      err.httpStatus as 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504,
    );
  }

  safeLog('error', 'unhandled_worker_error', {
    requestId,
    path: c.req.path,
    error: err instanceof Error ? err.message : 'unknown',
  });

  const safeErr = new RelayNestError({
    httpStatus: 500,
    code: 'service_unavailable',
    message: 'Unexpected internal error.',
    type: 'api_error',
    retryable: false,
  });
  return c.json(buildErrorBody(safeErr, requestId), 500);
};
