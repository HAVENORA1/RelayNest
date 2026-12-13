import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import {
  readBoundedJsonBody,
  readOptionalBoundedJsonBody,
} from '../../middleware/validation.middleware';
import {
  parseStrictBody,
  ProviderCreateSchema,
  ProviderTestRequestSchema,
  ProviderUpdateSchema,
} from '../../schemas/admin.schema';

export function createAdminProvidersRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/providers', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.providers.list();
    return c.json({ data: items }, 200);
  });

  router.get('/providers/:id', async (c) => {
    const { services } = createContainer(c.env);
    const item = await services.providers.getById(c.req.param('id'));
    return c.json({ data: item }, 200);
  });

  router.post('/providers', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ProviderCreateSchema, raw);
    const created = await services.providers.create(input);
    return c.json({ data: created }, 201);
  });

  router.patch('/providers/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ProviderUpdateSchema, raw);
    const updated = await services.providers.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.delete('/providers/:id', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    await services.providers.delete(id);
    return c.json({ data: { deleted: true, id } }, 200);
  });

  router.post('/providers/:id/test', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readOptionalBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(ProviderTestRequestSchema, raw);
    const result = await services.providers.testConnection(
      c.req.param('id'),
      c.get('requestId'),
      input,
    );
    return c.json({ data: result }, 200);
  });

  router.post('/providers/:id/reset-health', async (c) => {
    const { services } = createContainer(c.env);
    const updated = await services.providers.resetHealth(c.req.param('id'));
    return c.json({ data: updated }, 200);
  });

  router.get('/providers/:id/remote-models', async (c) => {
    const { services } = createContainer(c.env);
    const result = await services.providers.listRemoteModels(
      c.req.param('id'),
      c.get('requestId'),
    );
    return c.json({ data: result }, 200);
  });

  return router;
}
