import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { parsePaginationQuery } from '../../middleware/validation.middleware';
import { RelayNestError } from '../../utils/errors';

const VALID_GROUP_BY = new Set(['provider', 'model', 'credential', 'day']);

export function createAdminUsageRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/usage/summary', async (c) => {
    const { services } = createContainer(c.env);
    const groupByRaw = c.req.query('group_by') ?? 'provider';
    if (!VALID_GROUP_BY.has(groupByRaw)) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'group_by must be one of: provider, model, credential, day.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'group_by',
      });
    }

    const sinceRaw = c.req.query('since');
    let sinceMs: number | undefined;
    if (sinceRaw !== undefined && sinceRaw !== '') {
      const parsed = Number(sinceRaw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'since must be a non-negative Unix timestamp in milliseconds.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'since',
        });
      }
      sinceMs = parsed;
    }

    const summary = await services.usage.summarize(
      groupByRaw as 'provider' | 'model' | 'credential' | 'day',
      sinceMs,
    );
    return c.json({ data: summary }, 200);
  });

  router.get('/usage/events', async (c) => {
    const { services } = createContainer(c.env);
    const { limit, cursor } = parsePaginationQuery(c.req.url);
    const result = await services.usage.listEvents(limit, cursor);
    return c.json({ data: result }, 200);
  });

  return router;
}
