import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import type { InMemoryIpLimiter } from '../../services/rate-limit.service';
import { sharedPreAuthAdminLimiter } from '../../services/rate-limit.service';

export function createAdminHostingRoutes(
  preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/hosting', async (c) => {
    const { services } = createContainer(c.env, preAuthLimiter);
    const report = await services.hosting.getHostingReport();
    return c.json({ data: report }, 200);
  });

  router.post('/hosting/refresh', async (c) => {
    const { services } = createContainer(c.env, preAuthLimiter);
    const refresh = await services.hosting.refreshFromCloudflareAnalytics();
    await services.audit.record('hosting.refresh', 'hosting_metrics', null, {
      updated: refresh.updated,
      reason: refresh.reason ?? null,
    });
    const report = await services.hosting.getHostingReport();
    return c.json({ data: { refresh, report } }, 200);
  });

  return router;
}
