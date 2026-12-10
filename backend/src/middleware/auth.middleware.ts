import type { MiddlewareHandler } from 'hono';
import type { AppVariables, Env } from '../types';
import { AuthService } from '../services/auth.service';
import { KeysRepository } from '../repositories/keys.repository';

export function createGatewayAuthMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const authService = new AuthService(new KeysRepository(c.env.DB));
    const client = await authService.authenticateGateway(c.req.header('authorization'));
    c.set('client', client);
    await next();
  };
}

export function createAdminAuthMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const authService = new AuthService(new KeysRepository(c.env.DB));
    await authService.authenticateAdmin(c.req.header('authorization'), c.env);
    c.set('isAdmin', true);
    await next();
  };
}
