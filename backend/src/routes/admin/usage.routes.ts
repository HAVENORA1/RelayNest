import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { parsePaginationQuery } from '../../middleware/validation.middleware';
import type { GatewayRequestRow } from '../../repositories/usage.repository';
import { RelayNestError } from '../../utils/errors';

const VALID_GROUP_BY = new Set(['provider', 'account', 'model', 'credential', 'day']);
const VALID_REQUEST_STATUSES = new Set<GatewayRequestRow['status']>([
  'success',
  'client_error',
  'provider_error',
  'no_provider',
  'service_error',
]);

function parseOptionalSinceMs(sinceRaw: string | undefined): number | undefined {
  if (sinceRaw === undefined || sinceRaw === '') return undefined;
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
  return parsed;
}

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
        message: 'group_by must be one of: provider, account, model, credential, day.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'group_by',
      });
    }

    const sinceMs = parseOptionalSinceMs(c.req.query('since'));

    const summary = await services.usage.summarize(
      groupByRaw as 'provider' | 'account' | 'model' | 'credential' | 'day',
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

  router.get('/requests', async (c) => {
    const { services } = createContainer(c.env);
    const { limit, cursor } = parsePaginationQuery(c.req.url);
    const statusRaw = c.req.query('status');
    let status: GatewayRequestRow['status'] | undefined;
    if (statusRaw !== undefined && statusRaw !== '') {
      if (!VALID_REQUEST_STATUSES.has(statusRaw as GatewayRequestRow['status'])) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message:
            'status must be one of: success, client_error, provider_error, no_provider, service_error.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'status',
        });
      }
      status = statusRaw as GatewayRequestRow['status'];
    }

    const clientId = c.req.query('client_id')?.trim() || undefined;
    const model = c.req.query('model')?.trim() || undefined;
    const sinceMs = parseOptionalSinceMs(c.req.query('since'));

    const result = await services.usage.listRequests({
      limit,
      cursor,
      status,
      clientId,
      model,
      sinceMs,
    });
    return c.json({ data: result }, 200);
  });

  return router;
}
