import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import type { RoutingPolicyRow } from '../../repositories/routing.repository';
import { createContainer } from '../../container';
import { readBoundedJsonBody } from '../../middleware/validation.middleware';
import { parseStrictBody, RoutingUpdateSchema } from '../../schemas/admin.schema';

export function toRoutingPolicyDto(row: RoutingPolicyRow) {
  let retryPolicy: Record<string, unknown> = {};
  try {
    retryPolicy = JSON.parse(row.retry_policy_json) as Record<string, unknown>;
  } catch {
    retryPolicy = {};
  }
  return {
    id: row.id,
    selection_strategy: row.selection_strategy,
    free_only: row.free_only === 1,
    auto_routing_enabled: row.auto_routing_enabled === 1,
    max_total_attempts: row.max_total_attempts,
    max_per_provider_attempts: row.max_per_provider_attempts,
    request_timeout_ms: row.request_timeout_ms,
    cooldown_seconds: row.cooldown_seconds,
    circuit_failure_threshold: row.circuit_failure_threshold,
    circuit_window_seconds: row.circuit_window_seconds,
    circuit_cooldown_seconds: row.circuit_cooldown_seconds,
    retry_policy: retryPolicy,
    updated_at: row.updated_at,
  };
}

export function createAdminRoutingRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/routing', async (c) => {
    const { services } = createContainer(c.env);
    const policy = await services.routing.getActivePolicy();
    return c.json({ data: toRoutingPolicyDto(policy) }, 200);
  });

  router.patch('/routing', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(RoutingUpdateSchema, raw);
    const updated = await services.routing.updatePolicy(input);
    return c.json({ data: toRoutingPolicyDto(updated) }, 200);
  });

  return router;
}
