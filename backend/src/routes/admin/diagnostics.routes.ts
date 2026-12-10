import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { APP_VERSION } from '../../services/health.service';
import type { InMemoryIpLimiter } from '../../services/rate-limit.service';
import { sharedPreAuthAdminLimiter } from '../../services/rate-limit.service';

export function createAdminDiagnosticsRoutes(
  preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/diagnostics', (c) => {
    const configuredVersions: number[] = [];
    if (c.env.CREDENTIAL_ENCRYPTION_KEY && c.env.CREDENTIAL_ENCRYPTION_KEY.trim().length > 0) {
      configuredVersions.push(1);
    }
    if (
      c.env.CREDENTIAL_ENCRYPTION_KEY_V2 &&
      c.env.CREDENTIAL_ENCRYPTION_KEY_V2.trim().length > 0
    ) {
      configuredVersions.push(2);
    }
    const activeVersion = c.env.CREDENTIAL_ENCRYPTION_ACTIVE_VERSION
      ? Number(c.env.CREDENTIAL_ENCRYPTION_ACTIVE_VERSION)
      : 1;

    return c.json(
      {
        data: {
          app_version: APP_VERSION,
          environment: c.env.ENVIRONMENT ?? 'production',
          bindings: {
            d1_configured: Boolean(c.env.DB),
            kv_configured: Boolean(c.env.KV),
            edge_rate_limiter_bound: Boolean(c.env.RATE_LIMITER),
            analytics_configured: Boolean(c.env.CF_ANALYTICS_TOKEN && c.env.CF_ACCOUNT_ID),
          },
          encryption: {
            active_version: Number.isInteger(activeVersion) ? activeVersion : 1,
            available_versions: configuredVersions,
          },
          pre_auth_isolate_limiter: {
            status: 'temporary',
            note: 'Per-isolate memory diagnostic only; resets on Worker isolate recycle and cannot be aggregated globally.',
            ...preAuthLimiter.getDiagnostics(),
          },
        },
      },
      200,
    );
  });

  return router;
}
