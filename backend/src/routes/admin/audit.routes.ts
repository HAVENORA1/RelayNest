import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { parsePaginationQuery } from '../../middleware/validation.middleware';

export function createAdminAuditRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/audit', async (c) => {
    const { services } = createContainer(c.env);
    const { limit, cursor } = parsePaginationQuery(c.req.url);
    const page = await services.audit.listPage(limit, cursor);
    const items = page.items.map((row) => {
      let safeMetadata: Record<string, unknown> = {};
      try {
        safeMetadata = JSON.parse(row.safe_metadata_json) as Record<string, unknown>;
      } catch {
        safeMetadata = {};
      }
      return {
        id: row.id,
        actor: row.actor,
        action: row.action,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        safe_metadata: safeMetadata,
        created_at: row.created_at,
      };
    });
    return c.json({ data: { items, next_cursor: page.next_cursor } }, 200);
  });

  return router;
}
