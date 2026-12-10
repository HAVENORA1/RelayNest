import { Hono } from 'hono';
import type { AppVariables, Env } from '../types';
import { createContainer } from '../container';
import { createGatewayAuthMiddleware } from '../middleware/auth.middleware';

export function createModelsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/v1/models', createGatewayAuthMiddleware(), async (c) => {
    const { services } = createContainer(c.env);
    const list = await services.routing.listPublicModels();
    c.header('x-request-id', c.get('requestId'));
    return c.json(list, 200);
  });

  return router;
}
