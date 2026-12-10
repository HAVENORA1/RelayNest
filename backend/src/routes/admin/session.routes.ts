import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { APP_VERSION } from '../../services/health.service';

export function createAdminSessionRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/session', (c) => {
    return c.json(
      {
        data: {
          authenticated: true,
          role: 'owner',
          app_version: APP_VERSION,
          environment: c.env.ENVIRONMENT ?? 'production',
          time: new Date().toISOString(),
        },
      },
      200,
    );
  });

  return router;
}
