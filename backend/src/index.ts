import { Hono } from 'hono';
import type { AppVariables, Env } from './types';
import { createContainer } from './container';
import { requestIdMiddleware } from './middleware/request-id.middleware';
import { corsMiddleware } from './middleware/cors.middleware';
import { handleAppError } from './middleware/error.middleware';
import { createAdminAuthMiddleware } from './middleware/auth.middleware';
import {
  createPostAuthAdminRateLimitMiddleware,
  createPreAuthAdminRateLimitMiddleware,
} from './middleware/rate-limit.middleware';
import {
  InMemoryIpLimiter,
  sharedPreAuthAdminLimiter,
} from './services/rate-limit.service';
import { createHealthRoutes } from './routes/health.routes';
import { createModelsRoutes } from './routes/models.routes';
import { createGatewayRoutes, type GatewayRouteOptions } from './routes/gateway.routes';
import { createAdminSessionRoutes } from './routes/admin/session.routes';
import { createAdminDashboardRoutes } from './routes/admin/dashboard.routes';
import { createAdminProvidersRoutes } from './routes/admin/providers.routes';
import { createAdminAccountsRoutes } from './routes/admin/accounts.routes';
import { createAdminCredentialsRoutes } from './routes/admin/credentials.routes';
import { createAdminGroupsRoutes } from './routes/admin/groups.routes';
import { createAdminModelsRoutes } from './routes/admin/models.routes';
import { createAdminKeysRoutes } from './routes/admin/keys.routes';
import { createAdminRoutingRoutes } from './routes/admin/routing.routes';
import { createAdminUsageRoutes } from './routes/admin/usage.routes';
import { createAdminHostingRoutes } from './routes/admin/hosting.routes';
import { createAdminAlertsRoutes } from './routes/admin/alerts.routes';
import { createAdminSettingsRoutes } from './routes/admin/settings.routes';
import { createAdminBackupRoutes } from './routes/admin/backup.routes';
import { createAdminAuditRoutes } from './routes/admin/audit.routes';
import { createAdminDiagnosticsRoutes } from './routes/admin/diagnostics.routes';
import { buildErrorBody, RelayNestError } from './utils/errors';
import { safeLog } from './utils/redact';

export interface AppOptions {
  preAuthLimiter?: InMemoryIpLimiter;
  gatewayOptions?: GatewayRouteOptions;
}

export function createApp(options?: AppOptions): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const preAuthLimiter = options?.preAuthLimiter ?? sharedPreAuthAdminLimiter;
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  app.use('*', requestIdMiddleware);
  app.use('*', corsMiddleware);
  app.onError(handleAppError);

  // Public health routes (0 D1 writes)
  app.route('/', createHealthRoutes());

  // Gateway routes (Bearer rn_...)
  app.route('/', createModelsRoutes());
  app.route('/', createGatewayRoutes(options?.gatewayOptions));

  // Admin routes: pre-auth IP rate limit -> admin Bearer rna_... auth -> post-auth D1 global rate limit
  const admin = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  admin.use('*', createPreAuthAdminRateLimitMiddleware(preAuthLimiter));
  admin.use('*', createAdminAuthMiddleware());
  admin.use('*', createPostAuthAdminRateLimitMiddleware());

  admin.route('/', createAdminSessionRoutes());
  admin.route('/', createAdminDashboardRoutes(preAuthLimiter));
  admin.route('/', createAdminProvidersRoutes());
  admin.route('/', createAdminAccountsRoutes());
  admin.route('/', createAdminCredentialsRoutes());
  admin.route('/', createAdminGroupsRoutes());
  admin.route('/', createAdminModelsRoutes());
  admin.route('/', createAdminKeysRoutes());
  admin.route('/', createAdminRoutingRoutes());
  admin.route('/', createAdminUsageRoutes());
  admin.route('/', createAdminHostingRoutes(preAuthLimiter));
  admin.route('/', createAdminAlertsRoutes());
  admin.route('/', createAdminSettingsRoutes());
  admin.route('/', createAdminBackupRoutes());
  admin.route('/', createAdminAuditRoutes());
  admin.route('/', createAdminDiagnosticsRoutes(preAuthLimiter));

  app.route('/admin/v1', admin);

  app.notFound((c) => {
    const requestId = c.get('requestId') ?? `req_${crypto.randomUUID()}`;
    c.header('x-request-id', requestId);
    const err = new RelayNestError({
      httpStatus: 404,
      code: 'not_found',
      message: `Route ${c.req.method} ${c.req.path} was not found.`,
      type: 'invalid_request_error',
      retryable: false,
    });
    return c.json(buildErrorBody(err, requestId), 404);
  });

  return app;
}

const defaultApp = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return Promise.resolve(defaultApp.fetch(request, env, ctx));
  },

  scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): void {
    const run = async () => {
      try {
        const { services } = createContainer(env);
        const result = await services.cron.runHourly();
        safeLog('info', 'cron_hourly_completed', result);
      } catch (err) {
        safeLog('error', 'cron_hourly_failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    };
    ctx.waitUntil(run());
  },
};
