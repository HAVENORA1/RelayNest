import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import {
  ModelCreateSchema,
  ModelEligibleAccountsUpdateSchema,
  ModelUpdateSchema,
  parseStrictBody,
} from '../../schemas/admin.schema';

export function createAdminModelsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/models', async (c) => {
    const { services } = createContainer(c.env);
    const providerId = c.req.query('provider_id') || undefined;
    const groupId = c.req.query('group_id') || undefined;
    const items = await services.models.list({ providerId, groupId });
    return c.json({ data: items }, 200);
  });

  router.post('/models', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ModelCreateSchema, raw);
    const created = await services.models.create(input);
    return c.json({ data: created }, 201);
  });

  router.patch('/models/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ModelUpdateSchema, raw);
    const updated = await services.models.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.put('/models/:id/eligible-accounts', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ModelEligibleAccountsUpdateSchema, raw);
    const updated = await services.models.updateEligibleAccounts(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.delete('/models/:id', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    await services.models.delete(id);
    return c.json({ data: { deleted: true, id } }, 200);
  });

  router.post('/models/:id/test', async (c) => {
    const { services } = createContainer(c.env);
    const result = await services.models.testAvailability(
      c.req.param('id'),
      c.get('requestId'),
    );
    return c.json({ data: result }, 200);
  });

  return router;
}
