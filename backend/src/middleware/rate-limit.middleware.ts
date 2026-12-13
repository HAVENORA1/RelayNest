import type { MiddlewareHandler } from 'hono';
import type { AppVariables, Env } from '../types';
import { RateLimitRepository } from '../repositories/rate-limit.repository';
import { SettingsRepository } from '../repositories/settings.repository';
import { SettingsService } from '../services/settings.service';
import {
  InMemoryIpLimiter,
  RateLimitService,
  sharedPreAuthAdminLimiter,
} from '../services/rate-limit.service';

export function createGatewayRateLimitMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const client = c.get('client');
    if (!client) {
      await next();
      return;
    }
    const db = c.get('trackedDb') ?? c.env.DB;
    const sharedSettings =
      c.get('sharedSettings') ?? new SettingsService(new SettingsRepository(db));
    c.set('sharedSettings', sharedSettings);
    const rateLimitService = new RateLimitService(
      new RateLimitRepository(db),
      sharedSettings,
    );
    const info = await rateLimitService.enforceGatewayLimit(client.id, client.rateLimitPerMin);
    c.set('rateLimitInfo', info);
    await next();
    c.header('x-ratelimit-limit', String(info.limit));
    c.header('x-ratelimit-remaining', String(info.remaining));
    c.header('x-ratelimit-reset', String(info.resetSeconds));
  };
}

export function createPreAuthAdminRateLimitMiddleware(
  preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const rateLimitService = new RateLimitService(
      new RateLimitRepository(c.env.DB),
      new SettingsService(new SettingsRepository(c.env.DB)),
      preAuthLimiter,
    );
    await rateLimitService.enforcePreAuthAdminIp(c.req.raw.headers, c.env);
    await next();
  };
}

export function createPostAuthAdminRateLimitMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  return async (c, next) => {
    const db = c.get('trackedDb') ?? c.env.DB;
    const sharedSettings =
      c.get('sharedSettings') ?? new SettingsService(new SettingsRepository(db));
    c.set('sharedSettings', sharedSettings);
    const rateLimitService = new RateLimitService(
      new RateLimitRepository(db),
      sharedSettings,
    );
    const info = await rateLimitService.enforcePostAuthAdminGlobal();
    c.set('rateLimitInfo', info);
    await next();
    c.header('x-ratelimit-limit', String(info.limit));
    c.header('x-ratelimit-remaining', String(info.remaining));
    c.header('x-ratelimit-reset', String(info.resetSeconds));
  };
}
