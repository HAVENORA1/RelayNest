import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import { KeyCreateSchema, KeyUpdateSchema, parseStrictBody } from '../../schemas/admin.schema';

export function createAdminKeysRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/keys', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.keys.list();
    return c.json({ data: items }, 200);
  });

  router.post('/keys', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(KeyCreateSchema, raw);
    const created = await services.keys.create(input);
    return c.json({ data: created }, 201);
  });

  router.patch('/keys/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(KeyUpdateSchema, raw);
    const updated = await services.keys.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.post('/keys/:id/revoke', async (c) => {
    const { services } = createContainer(c.env);
    const revoked = await services.keys.revoke(c.req.param('id'));
    return c.json({ data: revoked }, 200);
  });

  router.delete('/keys/:id', async (c) => {
    const { services } = createContainer(c.env);
    const revoked = await services.keys.revoke(c.req.param('id'));
    return c.json({ data: revoked }, 200);
  });

  router.post('/keys/:id/rotate', async (c) => {
    const { services } = createContainer(c.env);
    const result = await services.keys.rotate(c.req.param('id'));
    return c.json({ data: result }, 200);
  });

  return router;
}
