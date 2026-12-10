import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import {
  GroupCreateSchema,
  GroupUpdateSchema,
  parseStrictBody,
} from '../../schemas/admin.schema';

export function createAdminGroupsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/groups', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.groups.list();
    return c.json({ data: items }, 200);
  });

  router.get('/groups/:id', async (c) => {
    const { services } = createContainer(c.env);
    const detail = await services.groups.getDetail(c.req.param('id'));
    return c.json({ data: detail }, 200);
  });

  router.post('/groups', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(GroupCreateSchema, raw);
    const created = await services.groups.create(input);
    return c.json({ data: created }, 201);
  });

  router.patch('/groups/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(GroupUpdateSchema, raw);
    const updated = await services.groups.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.delete('/groups/:id', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    await services.groups.delete(id);
    return c.json({ data: { deleted: true, id } }, 200);
  });

  return router;
}
