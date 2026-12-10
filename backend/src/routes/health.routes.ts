import { Hono, type Context } from 'hono';
import type { AppVariables, Env } from '../types';
import { HealthService } from '../services/health.service';
import { SettingsRepository } from '../repositories/settings.repository';

export function createHealthRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  const handler = async (c: Context<{ Bindings: Env; Variables: AppVariables }>) => {
    const healthService = new HealthService(c.env.DB, new SettingsRepository(c.env.DB));
    const result = await healthService.check(c.get('requestId'));
    c.header('x-request-id', c.get('requestId'));
    return c.json(result.body, result.ok ? 200 : 503);
  };

  router.get('/health', handler);
  router.get('/v1/health', handler);

  return router;
}
