import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import {
  readBoundedJsonBody,
  readOptionalBoundedJsonBody,
} from '../../middleware/validation.middleware';
import {
  AccountCreateSchema,
  AccountTestRequestSchema,
  AccountUpdateSchema,
  parseStrictBody,
} from '../../schemas/admin.schema';
import { RelayNestError } from '../../utils/errors';

function parseOptionalBooleanQuery(raw: string | undefined, param: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new RelayNestError({
    httpStatus: 422,
    code: 'validation_failed',
    message: `Query parameter "${param}" must be "true" or "false".`,
    type: 'invalid_request_error',
    retryable: false,
    param,
  });
}

function parseOptionalEmptyModelPolicy(
  raw: string | undefined,
): 'switch_to_all_accounts' | 'disable_models' | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'switch_to_all_accounts' || raw === 'disable_models') {
    return raw;
  }
  throw new RelayNestError({
    httpStatus: 422,
    code: 'validation_failed',
    message:
      'Query parameter "on_empty_model_eligibility" must be "switch_to_all_accounts" or "disable_models".',
    type: 'invalid_request_error',
    retryable: false,
    param: 'on_empty_model_eligibility',
  });
}

export function createAdminAccountsRoutes(): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/accounts', async (c) => {
    const { services } = createContainer(c.env);
    const providerId = c.req.query('provider_id')?.trim() || undefined;
    const items = await services.accounts.list(providerId);
    return c.json({ data: items }, 200);
  });

  router.get('/providers/:providerId/accounts', async (c) => {
    const { services } = createContainer(c.env);
    const items = await services.accounts.listByProvider(c.req.param('providerId'));
    return c.json({ data: items }, 200);
  });

  router.post('/providers/:providerId/accounts', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(AccountCreateSchema, raw);
    const created = await services.accounts.create(c.req.param('providerId'), input);
    return c.json({ data: created }, 201);
  });

  router.get('/accounts/:id', async (c) => {
    const { services } = createContainer(c.env);
    const detail = await services.accounts.getById(c.req.param('id'));
    return c.json({ data: detail }, 200);
  });

  router.patch('/accounts/:id', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(AccountUpdateSchema, raw);
    const updated = await services.accounts.update(c.req.param('id'), input);
    return c.json({ data: updated }, 200);
  });

  router.post('/accounts/:id/reset-health', async (c) => {
    const { services } = createContainer(c.env);
    const updated = await services.accounts.resetHealth(c.req.param('id'));
    return c.json({ data: updated }, 200);
  });

  router.post('/accounts/:id/test', async (c) => {
    const { services } = createContainer(c.env);
    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
    const raw = await readOptionalBoundedJsonBody(c.req.raw, limit);
    const input = parseStrictBody(AccountTestRequestSchema, raw);
    const result = await services.accounts.testConnection(
      c.req.param('id'),
      c.get('requestId'),
      input.credential_id,
    );
    return c.json({ data: result }, 200);
  });

  router.delete('/accounts/:id', async (c) => {
    const { services } = createContainer(c.env);
    const id = c.req.param('id');
    const reassignToAccountId = c.req.query('reassign_to_account_id')?.trim() || undefined;
    const transferModelEligibility = parseOptionalBooleanQuery(
      c.req.query('transfer_model_eligibility'),
      'transfer_model_eligibility',
    );
    const onEmptyModelEligibility = parseOptionalEmptyModelPolicy(
      c.req.query('on_empty_model_eligibility'),
    );
    const confirmLastAccount = parseOptionalBooleanQuery(
      c.req.query('confirm_last_account'),
      'confirm_last_account',
    );

    await services.accounts.delete(id, {
      reassignToAccountId,
      transferModelEligibility,
      onEmptyModelEligibility,
      confirmLastAccount,
    });
    return c.json({ data: { deleted: true, id } }, 200);
  });

  return router;
}
