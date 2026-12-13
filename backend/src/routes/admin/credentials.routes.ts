import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import {
  CredentialCreateSchema,
  CredentialUpdateSchema,
  parseStrictBody,
} from '../../schemas/admin.schema';

export function createAdminCredentialsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/providers/:providerId/credentials', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.credentials.listByProvider(c.req.param('providerId'));
    return c.json({ data: items }, 200);
  });

  router.post('/providers/:providerId/credentials', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(CredentialCreateSchema, raw);
    const created = await services.credentials.add(c.req.param('providerId'), input);
    return c.json({ data: created }, 201);
  });

  router.get('/accounts/:accountId/credentials', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.credentials.listByAccount(c.req.param('accountId'));
    return c.json({ data: items }, 200);
  });

  router.post('/accounts/:accountId/credentials', async (c) => {
    const { services } = createContainer(c.env);
    const accountId = c.req.param('accountId');
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(CredentialCreateSchema, raw);
    if (input.account_id && input.account_id !== accountId) {
      throw new (await import('../../utils/errors')).RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Body account_id must match the route accountId parameter.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'account_id',
      });
    }
    const created = await services.credentials.addForAccount(accountId, input);
    return c.json({ data: created }, 201);
  });

  router.patch('/credentials/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(CredentialUpdateSchema, raw);
    const updated = await services.credentials.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.delete('/credentials/:id', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    await services.credentials.delete(id);
    return c.json({ data: { deleted: true, id } }, 200);
  });

  router.post('/credentials/:id/test', async (c) => {
    const { services } = createContainer(c.env);
    const result = await services.credentials.testCredential(
      c.req.param('id'),
      c.get('requestId'),
    );
    return c.json({ data: result }, 200);
  });

  router.get('/quotas', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.quotas.listCredentialQuotas();
    return c.json({ data: items }, 200);
  });

  return router;
}
