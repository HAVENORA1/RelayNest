import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';

export function createAdminBackupRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/backup/export', async (c) => {
    const { services } = createContainer(c.env);
    const exported = await services.backup.exportNonSecret();
    await services.audit.record('backup.export', 'backup', null, {
      schema_version: exported.schema_version,
    });
    return c.json({ data: exported }, 200);
  });

  router.post('/backup/import', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const dryRunParam = c.req.query('dry_run') ?? 'false';
    const dryRun = dryRunParam === 'true' || dryRunParam === '1';
    const allowAllowlistParam = c.req.query('allow_allowlist_change') ?? 'false';
    const allowAllowlistChange = allowAllowlistParam === 'true' || allowAllowlistParam === '1';
    const result = await services.backup.importNonSecret(raw, dryRun, { allowAllowlistChange });
    return c.json({ data: result }, 200);
  });

  return router;
}
