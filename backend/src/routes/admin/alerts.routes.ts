import { Hono, type Context } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import {
  parsePaginationQuery,
  readBoundedJsonBody,
} from '../../middleware/validation.middleware';
import {
  AlertThresholdsUpdateSchema,
  parseStrictBody,
} from '../../schemas/admin.schema';
import { RelayNestError } from '../../utils/errors';
import { nowMs } from '../../utils/time';

export function createAdminAlertsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/alerts', async (c) => {
    const { services } = createContainer(c.env);
    const { limit } = parsePaginationQuery(c.req.url);
    const onlyOpenParam = c.req.query('open') ?? c.req.query('only_open') ?? 'false';
    const onlyOpen = onlyOpenParam === 'true' || onlyOpenParam === '1';
    const items = await services.alerts.list(onlyOpen, limit);
    return c.json({ data: items }, 200);
  });

  const ackHandler = async (c: Context<{ Bindings: Env; Variables: AppVariables }>) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id') ?? '';
    const ok = await services.alerts.acknowledge(id);
    if (!ok) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Alert event not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await services.audit.record('alert.ack', 'alert_event', id);
    return c.json({ data: { acknowledged: true, id } }, 200);
  };

  router.post('/alerts/:id/ack', ackHandler);
  router.post('/alerts/:id/acknowledge', ackHandler);

  router.post('/alerts/:id/resolve', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    const ok = await services.alerts.resolve(id);
    if (!ok) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Alert event not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await services.audit.record('alert.resolve', 'alert_event', id);
    return c.json({ data: { resolved: true, id } }, 200);
  });

  router.patch('/alerts/thresholds', async (c) => {
    const { repos, services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const thresholds = parseStrictBody(AlertThresholdsUpdateSchema, raw);
    await repos.settings.setJson('alerts.thresholds', thresholds, nowMs());
    await services.audit.record('alerts.thresholds.update', 'settings', 'alerts.thresholds', {
      thresholds,
    });
    return c.json({ data: thresholds }, 200);
  });

  return router;
}
