import { Hono } from 'hono';
import type { AppVariables, Env } from '../types';
import { createContainer } from '../container';
import { createGatewayAuthMiddleware } from '../middleware/auth.middleware';
import { createGatewayRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { readBoundedJsonBody } from '../middleware/validation.middleware';
import { validateChatCompletionBody, type ValidatedChatRequest } from '../schemas/gateway.schema';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export function createGatewayRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.post(
    '/v1/chat/completions',
    createGatewayAuthMiddleware(),
    createGatewayRateLimitMiddleware(),
    async (c) => {
      const requestId = c.get('requestId');
      const requestStartMs = c.get('requestStartMs');
      const client = c.get('client')!;
      const { services } = createContainer(c.env);

      let validated: ValidatedChatRequest;
      let rawModelRequested: string | null = null;

      try {
        let bodyLimitBytes = 2_097_152;
        let maxTextChars = 100_000;
        try {
          [bodyLimitBytes, maxTextChars] = await Promise.all([
            services.settings.getNumber('gateway.body_limit_bytes', 2_097_152),
            services.settings.getNumber('gateway.message_text_limit_chars', 100_000),
          ]);
        } catch {
          throw new RelayNestError({
            httpStatus: 503,
            code: 'service_unavailable',
            message: 'Gateway settings store is temporarily unavailable.',
            type: 'api_error',
            retryable: true,
          });
        }

        const rawJson = await readBoundedJsonBody(c.req.raw, bodyLimitBytes);
        if (rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
          const maybeModel = (rawJson as Record<string, unknown>).model;
          if (typeof maybeModel === 'string' && maybeModel.trim()) {
            rawModelRequested = maybeModel.trim().slice(0, 200);
          }
        }
        validated = validateChatCompletionBody(rawJson, maxTextChars);
      } catch (err) {
        const endNow = nowMs();
        const relayErr =
          err instanceof RelayNestError
            ? err
            : new RelayNestError({
                httpStatus: 400,
                code: 'invalid_request',
                message: 'Invalid gateway request.',
                type: 'invalid_request_error',
                retryable: false,
              });

        await services.usage.recordGatewayRequestBestEffort({
          id: requestId,
          client_id: client.id,
          model_requested: rawModelRequested,
          model_resolved: null,
          status: relayErr.httpStatus >= 500 ? 'service_error' : 'client_error',
          http_status: relayErr.httpStatus,
          attempts: 0,
          error_code: relayErr.code,
          duration_ms: endNow - requestStartMs,
          created_at: endNow,
        });
        throw relayErr;
      }

      let execCtx: { waitUntil(promise: Promise<unknown>): void } | undefined;
      try {
        execCtx = c.executionCtx;
      } catch {
        execCtx = undefined;
      }

      const outcome = await services.execution.executeChatCompletion({
        requestId,
        requestStartMs,
        clientId: client.id,
        req: validated,
        requestSignal: c.req.raw.signal,
        ctx: execCtx,
      });

      const headers = new Headers();
      headers.set('x-request-id', requestId);
      const rl = c.get('rateLimitInfo');
      if (rl) {
        headers.set('x-ratelimit-limit', String(rl.limit));
        headers.set('x-ratelimit-remaining', String(rl.remaining));
        headers.set('x-ratelimit-reset', String(rl.resetSeconds));
      }
      for (const [k, v] of Object.entries(outcome.headers)) {
        headers.set(k, v);
      }

      if (outcome.mode === 'stream') {
        headers.set('content-type', 'text/event-stream; charset=utf-8');
        headers.set('cache-control', 'no-cache, no-transform');
        return new Response(outcome.stream, {
          status: outcome.status,
          headers,
        });
      }

      headers.set('content-type', 'application/json; charset=utf-8');
      return new Response(JSON.stringify(outcome.body), {
        status: outcome.status,
        headers,
      });
    },
  );

  return router;
}
