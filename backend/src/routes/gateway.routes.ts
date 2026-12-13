import { Hono } from 'hono';
import type { AppVariables, Env } from '../types';
import { createContainer } from '../container';
import { createGatewayAuthMiddleware } from '../middleware/auth.middleware';
import { createGatewayRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { readBoundedJsonBody } from '../middleware/validation.middleware';
import { SettingsRepository } from '../repositories/settings.repository';
import { validateChatCompletionBody, type ValidatedChatRequest } from '../schemas/gateway.schema';
import { SettingsService } from '../services/settings.service';
import { shouldSkipDetailedTelemetryForStage } from '../services/write-budget.service';
import { TrackedD1Database } from '../utils/tracked-d1';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface GatewayRouteOptions {
  heartbeatIntervalMs?: number;
  leaseExtensionMs?: number;
  heartbeatTimeoutMs?: number;
  heartbeatMaxConsecutiveFailures?: number;
}

export function createGatewayRoutes(options?: GatewayRouteOptions): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.post(
    '/v1/chat/completions',
    createGatewayAuthMiddleware(),
    async (c, next) => {
      const requestId = c.get('requestId');
      const trackedDb = new TrackedD1Database(c.env.DB);
      c.set('trackedDb', trackedDb);
      const sharedSettings = new SettingsService(new SettingsRepository(trackedDb), {
        enableRequestCache: true,
      });
      c.set('sharedSettings', sharedSettings);
      const { services } = createContainer({ ...c.env, DB: trackedDb }, undefined, sharedSettings);

      // Reserve worst-case write budget BEFORE rate-limit DB writes execute when guard is enabled
      let policyAttempts = 3;
      let overallTimeoutMs = 60_000;
      let streamMaxMs = 600_000;
      try {
        const guardEnabled = await services.writeBudget.isGuardEnabled();
        if (guardEnabled) {
          const [policy, platformReqCap, platformStreamCap, configuredStreamMax] = await Promise.all([
            services.routing.getActivePolicy(),
            services.settings.getVerifiedPlatformRequestCapMs(),
            services.settings.getVerifiedPlatformStreamCapMs(),
            services.settings.getNumber('gateway.stream_max_duration_ms', 600_000),
          ]);
          c.set('preloadedPolicy', policy);
          policyAttempts = policy.max_total_attempts;
          overallTimeoutMs =
            platformReqCap !== null
              ? Math.min(policy.request_timeout_ms, platformReqCap)
              : policy.request_timeout_ms;
          streamMaxMs =
            platformStreamCap !== null
              ? Math.min(configuredStreamMax, platformStreamCap)
              : configuredStreamMax;
        }
      } catch (err) {
        if (err instanceof RelayNestError) throw err;
        throw new RelayNestError({
          httpStatus: 503,
          code: 'service_unavailable',
          message: 'D1 write-budget guard configuration is temporarily unavailable.',
          type: 'api_error',
          retryable: true,
          retryAfterSeconds: 5,
        });
      }

      const reservation = await services.writeBudget.beginGatewayReservation({
        requestId,
        isStreaming: false,
        maxAttempts: policyAttempts,
        overallTimeoutMs,
        streamMaxDurationMs: streamMaxMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
        trackedDb,
      });
      c.set('writeReservation', reservation);

      try {
        await next();
      } finally {
        if (reservation.enabled && !reservation.handedOffToStream) {
          await services.writeBudget.reconcile(reservation, trackedDb, {
            hadUncertainFailure: Boolean(c.error),
          });
        }
      }
    },
    createGatewayRateLimitMiddleware(),
    async (c) => {
      const requestId = c.get('requestId');
      const requestStartMs = c.get('requestStartMs');
      const client = c.get('client')!;
      const trackedDb = c.get('trackedDb');
      const reservation = c.get('writeReservation');
      const reqEnv: Env = trackedDb ? { ...c.env, DB: trackedDb } : c.env;
      const { services } = createContainer(reqEnv, undefined, c.get('sharedSettings'));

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

        const stageFlags = reservation?.enabled
          ? shouldSkipDetailedTelemetryForStage(reservation.stage)
          : { shedAllNonCriticalWrites: false };
        if (!stageFlags.shedAllNonCriticalWrites) {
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
        }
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
        writeBudget: services.writeBudget,
        reservation,
        trackedDb,
        preloadedPolicy: c.get('preloadedPolicy'),
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
        leaseExtensionMs: options?.leaseExtensionMs,
        heartbeatTimeoutMs: options?.heartbeatTimeoutMs,
        heartbeatMaxConsecutiveFailures: options?.heartbeatMaxConsecutiveFailures,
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
