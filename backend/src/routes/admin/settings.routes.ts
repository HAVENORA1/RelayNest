import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import { parseStrictBody, SettingsUpdateSchema } from '../../schemas/admin.schema';

export function createAdminSettingsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/settings', async (c) => {
    const { services } = createContainer(c.env);
    const all = await services.settings.getAll();
    return c.json({ data: all }, 200);
  });

  router.patch('/settings', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(SettingsUpdateSchema, raw);
    const updated = await services.settings.updateSettings(input.updates);
    await services.audit.record('settings.update', 'settings', null, {
      keys: Object.keys(input.updates),
    });
    return c.json({ data: updated }, 200);
  });

  return router;
}
