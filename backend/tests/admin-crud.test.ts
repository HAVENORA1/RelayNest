import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { MockFetchController, jsonResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';

describe('Admin API CRUD, Masking, Dashboard, Alerts, Audit & Backup', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function adminJson(
    app: ReturnType<typeof createApp>,
    env: Awaited<ReturnType<typeof createTestEnv>>['env'],
    ctx: ExecutionContext,
    method: string,
    path: string,
    body?: unknown,
  ) {
    const res = await app.request(
      path,
      {
        method,
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
      ctx,
    );
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, headers: res.headers, json };
  }

  it('manages providers, masked credentials, fallback groups, models, gateway keys, routing, alerts, settings & backup', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // Session & Health verification
    const healthOk = await app.request('/health', {}, bundle.env, bundle.ctx);
    expect(healthOk.status).toBe(200);
    const v1HealthOk = await app.request('/v1/health', {}, bundle.env, bundle.ctx);
    expect(v1HealthOk.status).toBe(200);

    bundle.db.unavailable = true;
    const healthDegraded = await app.request('/health', {}, bundle.env, bundle.ctx);
    expect(healthDegraded.status).toBe(503);
    bundle.db.unavailable = false;

    const sess = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/session');
    expect(sess.status).toBe(200);
    expect((sess.json.data as Record<string, unknown>).authenticated).toBe(true);

    // 1. Create OpenRouter provider
    const pRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/providers', {
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
      priority: 10,
      timeout_ms: 15000,
    });
    expect(pRes.status).toBe(201);
    const providerId = String((pRes.json.data as Record<string, unknown>).id);

    // Duplicate provider name -> 409 conflict
    const pDup = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/providers', {
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    expect(pDup.status).toBe(409);

    // 2. Add credential -> stored encrypted, returned masked without plaintext secret
    const rawSecret = 'sk-or-v1-secret-credential-99999';
    const cRes = await adminJson(
      app,
      bundle.env,
      bundle.ctx,
      'POST',
      `/admin/v1/providers/${providerId}/credentials`,
      { label: 'acct-1', secret: rawSecret },
    );
    expect(cRes.status).toBe(201);
    const credId = String((cRes.json.data as Record<string, unknown>).id);
    expect(JSON.stringify(cRes.json)).not.toContain(rawSecret);

    const cList = await adminJson(
      app,
      bundle.env,
      bundle.ctx,
      'GET',
      `/admin/v1/providers/${providerId}/credentials`,
    );
    expect(cList.status).toBe(200);
    expect(JSON.stringify(cList.json)).not.toContain(rawSecret);

    // Test credential connection against mock /key
    mockFetch.enqueue(() =>
      jsonResponse({ data: { limit: 50, limit_remaining: 49 } }, 200),
    );
    const cTest = await adminJson(
      app,
      bundle.env,
      bundle.ctx,
      'POST',
      `/admin/v1/credentials/${credId}/test`,
    );
    expect(cTest.status).toBe(200);
    expect((cTest.json.data as Record<string, unknown>).ok).toBe(true);

    // 3. Create fallback group & model; verify capability floor check and tightening rejection
    const gRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/groups', {
      public_id: 'fast-free',
      display_name: 'Fast Free',
      required_capabilities: { text_chat: true, streaming: true },
    });
    expect(gRes.status).toBe(201);
    const groupId = String((gRes.json.data as Record<string, unknown>).id);

    // Reserved 'auto' group public_id rejected
    const gAuto = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/groups', {
      public_id: 'auto',
      display_name: 'Reserved',
    });
    expect(gAuto.status).toBe(422);

    // Model lacking streaming fails against group floor
    const mBadFloor = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/models', {
      provider_id: providerId,
      group_id: groupId,
      upstream_model_id: 'meta-llama/llama-3.3-70b-instruct:free',
      display_name: 'Llama 3.3 70B',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: false, params: {} },
    });
    expect(mBadFloor.status).toBe(422);

    // Valid model succeeds
    const mRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/models', {
      provider_id: providerId,
      group_id: groupId,
      upstream_model_id: 'meta-llama/llama-3.3-70b-instruct:free',
      display_name: 'Llama 3.3 70B',
      cost_class: 'free',
      max_output_tokens: 4096,
      capabilities: { text_chat: true, streaming: true, params: { temperature: true } },
    });
    expect(mRes.status).toBe(201);
    const modelId = String((mRes.json.data as Record<string, unknown>).id);

    // Tightening group floor to require seed fails because member lacks seed capability
    const gTighten = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', `/admin/v1/groups/${groupId}`, {
      required_capabilities: { text_chat: true, streaming: true, params: { seed: true } },
    });
    expect(gTighten.status).toBe(422);

    // Generic HTTP mapping validation rejection when generic_http provider has missing mapping
    const genProv = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/providers', {
      name: 'CustomGen',
      base_url: 'https://custom.example.com',
      adapter_type: 'generic_http',
      auth_type: 'custom_header',
      auth_header_name: 'x-api-key',
    });
    expect(genProv.status).toBe(201);
    const genProvId = String((genProv.json.data as Record<string, unknown>).id);
    const badGenModel = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/models', {
      provider_id: genProvId,
      group_id: groupId,
      upstream_model_id: 'custom-1',
      display_name: 'Custom 1',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    expect(badGenModel.status).toBe(422);

    // 4. Gateway API key lifecycle: create once, list masked, atomic rotate, revoke
    const kRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/keys', {
      label: 'pixel-phone',
      rate_limit_per_min: 30,
    });
    expect(kRes.status).toBe(201);
    const keyData = kRes.json.data as Record<string, unknown>;
    const keyId = String(keyData.id);
    const keySecret1 = String(keyData.key);
    expect(keySecret1.startsWith('rn_')).toBe(true);

    const kList = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/keys');
    expect(JSON.stringify(kList.json)).not.toContain(keySecret1);

    const rotRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', `/admin/v1/keys/${keyId}/rotate`);
    expect(rotRes.status).toBe(200);
    const rotCreated = (rotRes.json.data as { created: { key: string; id: string } }).created;
    expect(rotCreated.key).not.toBe(keySecret1);

    // Old rotated key now fails gateway auth; new key succeeds on /v1/models
    const oldGwCall = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${keySecret1}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(oldGwCall.status).toBe(401);

    const newGwCall = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${rotCreated.key}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(newGwCall.status).toBe(200);

    // 5. Routing update rejects timeout exceeding verified platform cap
    await bundle.db
      .prepare(
        `UPDATE settings SET value_json = '{"value":30000,"verified":true}' WHERE key = 'platform.max_request_duration_ms'`,
      )
      .run();
    const badRouting = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/routing', {
      request_timeout_ms: 45000,
    });
    expect(badRouting.status).toBe(422);

    const goodRouting = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/routing', {
      selection_strategy: 'round_robin',
      request_timeout_ms: 25000,
    });
    expect(goodRouting.status).toBe(200);
    expect((goodRouting.json.data as Record<string, unknown>).selection_strategy).toBe('round_robin');

    // 6. Alert thresholds & settings validation
    const badThresh = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/alerts/thresholds', {
      notice: 80,
      warning: 70,
      critical: 90,
      emergency: 95,
      limit: 100,
    });
    expect(badThresh.status).toBe(422);

    const goodThresh = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/alerts/thresholds', {
      notice: 60,
      warning: 75,
      critical: 85,
      emergency: 95,
      limit: 100,
    });
    expect(goodThresh.status).toBe(200);

    // Read-only setting key rejected
    const badSet = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/settings', {
      updates: { 'nonexistent.key': 1 },
    });
    expect(badSet.status).toBe(422);

    // 7. Backup non-secret export & round-trip dry_run + live import
    const exp = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/backup/export');
    expect(exp.status).toBe(200);
    const expStr = JSON.stringify(exp.json.data);
    expect(expStr).not.toContain(rawSecret);
    expect(expStr).not.toContain(rotCreated.key);

    const dry = await adminJson(
      app,
      bundle.env,
      bundle.ctx,
      'POST',
      '/admin/v1/backup/import?dry_run=true',
      exp.json.data,
    );
    expect(dry.status).toBe(200);
    expect((dry.json.data as Record<string, unknown>).dry_run).toBe(true);

    const liveImp = await adminJson(
      app,
      bundle.env,
      bundle.ctx,
      'POST',
      '/admin/v1/backup/import?dry_run=false',
      exp.json.data,
    );
    expect(liveImp.status).toBe(200);
    expect((liveImp.json.data as Record<string, unknown>).dry_run).toBe(false);

    // 8. Dashboard, audit, diagnostics & model availability test
    mockFetch.enqueue(() =>
      jsonResponse({ data: [{ id: 'meta-llama/llama-3.3-70b-instruct:free' }] }, 200),
    );
    const mTest = await adminJson(app, bundle.env, bundle.ctx, 'POST', `/admin/v1/models/${modelId}/test`);
    expect(mTest.status).toBe(200);
    expect((mTest.json.data as Record<string, unknown>).available).toBe(true);

    const dash = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/dashboard');
    expect(dash.status).toBe(200);
    const dashData = dash.json.data as Record<string, unknown>;
    expect(dashData.gateway_base_url).toBe('https://relaynest-test.example.workers.dev/v1');
    expect(dashData.usage_today).toBeDefined();

    const auditRes = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/audit?limit=10');
    expect(auditRes.status).toBe(200);
    expect(JSON.stringify(auditRes.json)).not.toContain(rawSecret);

    const diagRes = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/diagnostics');
    expect(diagRes.status).toBe(200);
    expect((diagRes.json.data as { pre_auth_isolate_limiter: { status: string } }).pre_auth_isolate_limiter.status).toBe('temporary');

    // 9. Cover remaining admin endpoints (GET/PATCH/DELETE, alerts ack/resolve, usage, hosting, quotas, settings)
    const pGet = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/providers');
    expect(pGet.status).toBe(200);
    const pOne = await adminJson(app, bundle.env, bundle.ctx, 'GET', `/admin/v1/providers/${providerId}`);
    expect(pOne.status).toBe(200);
    const pPatch = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', `/admin/v1/providers/${providerId}`, { priority: 5 });
    expect(pPatch.status).toBe(200);
    mockFetch.enqueue(() => jsonResponse({ data: { limit: 100, limit_remaining: 95 } }, 200));
    const pTest = await adminJson(app, bundle.env, bundle.ctx, 'POST', `/admin/v1/providers/${providerId}/test`);
    expect(pTest.status).toBe(200);
    mockFetch.enqueue(() => jsonResponse({ data: [{ id: 'meta-llama/llama-3.3-70b-instruct:free' }] }, 200));
    const pRemote = await adminJson(app, bundle.env, bundle.ctx, 'GET', `/admin/v1/providers/${providerId}/remote-models`);
    expect(pRemote.status).toBe(200);

    const cPatch = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', `/admin/v1/credentials/${credId}`, { label: 'acct-renamed' });
    expect(cPatch.status).toBe(200);
    const qList = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/quotas');
    expect(qList.status).toBe(200);

    const gList = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/groups');
    expect(gList.status).toBe(200);
    const gDetail = await adminJson(app, bundle.env, bundle.ctx, 'GET', `/admin/v1/groups/${groupId}`);
    expect(gDetail.status).toBe(200);

    const mList = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/models');
    expect(mList.status).toBe(200);
    const mPatch = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', `/admin/v1/models/${modelId}`, { display_name: 'Llama 3.3 Updated' });
    expect(mPatch.status).toBe(200);

    const rGet = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/routing');
    expect(rGet.status).toBe(200);
    const uSum = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/usage/summary?group_by=provider');
    expect(uSum.status).toBe(200);
    const uEvt = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/usage/events?limit=10');
    expect(uEvt.status).toBe(200);
    const hGet = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/hosting');
    expect(hGet.status).toBe(200);
    const hRef = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/hosting/refresh');
    expect(hRef.status).toBe(200);

    // Settings GET + full validation checks
    const sGet = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/settings');
    expect(sGet.status).toBe(200);
    const sValid = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/settings', {
      updates: {
        'gateway.default_rate_limit_per_min': 90,
        'gateway.token_estimation_enabled': false,
        'security.d1_write_guard_enabled': true,
        'security.provider_host_allowlist': ['openrouter.ai', '*.groq.com'],
      },
    });
    expect(sValid.status).toBe(200);
    const sBadPlatform = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/settings', {
      updates: { 'platform.max_request_duration_ms': { value: 999999, verified: true } },
    });
    expect(sBadPlatform.status).toBe(422);
    const sBadAllowlist = await adminJson(app, bundle.env, bundle.ctx, 'PATCH', '/admin/v1/settings', {
      updates: { 'security.provider_host_allowlist': ['https://bad/path'] },
    });
    expect(sBadAllowlist.status).toBe(422);

    // Seed an alert and verify list, ack, resolve
    await bundle.db
      .prepare(
        `INSERT INTO alert_events (id, type, severity, title, detail, dedupe_key, created_at)
         VALUES ('alt_1', 'provider_unavailable', 'warning', 'Test alert', 'Detail', 'k1', ?)`,
      )
      .bind(Date.now())
      .run();
    const aList = await adminJson(app, bundle.env, bundle.ctx, 'GET', '/admin/v1/alerts?open=true');
    expect(aList.status).toBe(200);
    const aAck = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/alerts/alt_1/ack');
    expect(aAck.status).toBe(200);
    const aRes = await adminJson(app, bundle.env, bundle.ctx, 'POST', '/admin/v1/alerts/alt_1/resolve');
    expect(aRes.status).toBe(200);

    // Revoke key & delete model/credential/group/provider
    const kRev = await adminJson(app, bundle.env, bundle.ctx, 'POST', `/admin/v1/keys/${rotCreated.id}/revoke`);
    expect(kRev.status).toBe(200);
    const mDel = await adminJson(app, bundle.env, bundle.ctx, 'DELETE', `/admin/v1/models/${modelId}`);
    expect(mDel.status).toBe(200);
    const cDel = await adminJson(app, bundle.env, bundle.ctx, 'DELETE', `/admin/v1/credentials/${credId}`);
    expect(cDel.status).toBe(200);
    const gDel = await adminJson(app, bundle.env, bundle.ctx, 'DELETE', `/admin/v1/groups/${groupId}`);
    expect(gDel.status).toBe(200);
    const pDel = await adminJson(app, bundle.env, bundle.ctx, 'DELETE', `/admin/v1/providers/${providerId}`);
    expect(pDel.status).toBe(200);
  });
});
