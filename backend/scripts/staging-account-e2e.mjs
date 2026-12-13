#!/usr/bin/env node
import assert from 'node:assert/strict';

const BASE = process.env.STAGING_URL;
const ADMIN_TOKEN = process.env.STAGING_ADMIN;
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const KV_NAMESPACE_ID = process.env.STAGING_KV_NAMESPACE_ID || 'da6b62e6f1d946bd95a5526730ad1541';

assert.ok(BASE, 'STAGING_URL is required');
assert.ok(ADMIN_TOKEN, 'STAGING_ADMIN is required');
assert.ok(CF_ACCOUNT_ID, 'CLOUDFLARE_ACCOUNT_ID is required');
assert.ok(CF_API_TOKEN, 'CLOUDFLARE_API_TOKEN is required');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DUMMY_UPSTREAM_SECRET = 'gsk_staging_e2e_dummy_secret_not_real_0001';
const ADMIN_BATCH_LIMIT = 4;
const ADMIN_WINDOW_MS = 11_500;
let adminBatchCount = 0;

async function rawReq(path, init = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(init.admin !== false ? { authorization: `Bearer ${ADMIN_TOKEN}` } : {}),
    ...(init.headers || {}),
  };
  const res = await fetch(`${BASE}${path}`, {
    method: init.method || 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, cfRay: res.headers.get('cf-ray'), text, json };
}

async function pacedAdmin(path, init = {}) {
  if (adminBatchCount >= ADMIN_BATCH_LIMIT) {
    await sleep(ADMIN_WINDOW_MS);
    adminBatchCount = 0;
  }
  adminBatchCount += 1;
  return rawReq(path, { ...init, admin: true });
}

const created = {
  modelIds: [],
  credentialIds: [],
  accountIds: [],
  providerIds: [],
  groupIds: [],
  keyIds: [],
};

async function bestEffortCleanup() {
  for (const id of created.keyIds) {
    await pacedAdmin(`/admin/v1/keys/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const id of created.modelIds) {
    await pacedAdmin(`/admin/v1/models/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const id of created.credentialIds) {
    await pacedAdmin(`/admin/v1/credentials/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const id of created.accountIds) {
    await pacedAdmin(`/admin/v1/accounts/${id}?confirm_last_account=true`, {
      method: 'DELETE',
    }).catch(() => {});
  }
  for (const id of created.providerIds) {
    await pacedAdmin(`/admin/v1/providers/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const id of created.groupIds) {
    await pacedAdmin(`/admin/v1/groups/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  await pacedAdmin('/admin/v1/settings', {
    method: 'PATCH',
    body: {
      updates: {
        'gateway.default_rate_limit_per_min': 60,
        'admin.default_rate_limit_per_min': 120,
        'security.provider_host_allowlist': [],
      },
    },
  }).catch(() => {});
  await pacedAdmin('/admin/v1/routing', {
    method: 'PATCH',
    body: { max_per_provider_attempts: 1 },
  }).catch(() => {});
}

async function main() {
  // Align near start of a 10s wall-clock window & ensure clean edge state
  await sleep(12_000);
  while (Date.now() % 10_000 > 2500) {
    await sleep(500);
  }

  console.log('=== 1. HEALTH CHECK (with TLS readiness retry) ===');
  let health = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const res = await rawReq('/health', { admin: false });
      if (res.status === 200) {
        health = res;
        break;
      }
    } catch (err) {
      console.log(`Health attempt ${attempt} retry: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(5000);
  }
  assert.ok(health && health.status === 200 && health.json?.status === 'ok', 'Staging /health failed');
  console.log(JSON.stringify({ status: health.status, body: health.json, cfRay: health.cfRay }));

  console.log('=== 2. RATE_LIMITER ALLOW / DENY / WINDOW RECOVERY ===');
  const burst = [];
  for (let i = 1; i <= 8; i += 1) {
    const r = await rawReq('/admin/v1/session');
    burst.push({ i, status: r.status, code: r.json?.error?.code || 'ok' });
    await sleep(100);
  }
  console.log('BURST:', JSON.stringify(burst));
  assert.ok(burst.some((x) => x.status === 200), 'Expected at least one 200 during burst');
  assert.ok(burst.some((x) => x.status === 429), 'Expected at least one 429 during burst');

  await sleep(13_000);
  const recovered = await rawReq('/admin/v1/session');
  assert.equal(recovered.status, 200, `Expected recovery 200, got ${recovered.status}`);
  console.log('RECOVERED:', JSON.stringify({ status: recovered.status }));

  await sleep(ADMIN_WINDOW_MS);
  adminBatchCount = 0;

  console.log('=== 3. DIAGNOSTICS, HOSTING & SETTINGS ATOMIC BATCH ===');
  const diag = await pacedAdmin('/admin/v1/diagnostics');
  assert.equal(diag.status, 200, `Diagnostics failed: ${diag.text}`);
  assert.equal(diag.json?.data?.environment, 'staging');
  assert.equal(diag.json?.data?.bindings?.d1_configured, true);
  assert.equal(diag.json?.data?.bindings?.kv_configured, true);
  assert.equal(diag.json?.data?.bindings?.edge_rate_limiter_bound, true);
  assert.ok((diag.json?.data?.encryption?.available_versions || []).includes(1));

  const hosting = await pacedAdmin('/admin/v1/hosting');
  assert.equal(hosting.status, 200, `Hosting failed: ${hosting.text}`);

  const patchSettings = await pacedAdmin('/admin/v1/settings', {
    method: 'PATCH',
    body: {
      updates: {
        'gateway.default_rate_limit_per_min': 77,
        'admin.default_rate_limit_per_min': 144,
      },
    },
  });
  assert.equal(patchSettings.status, 200, `Settings patch failed: ${patchSettings.text}`);
  assert.equal(patchSettings.json?.data?.['gateway.default_rate_limit_per_min'], 77);
  assert.equal(patchSettings.json?.data?.['admin.default_rate_limit_per_min'], 144);

  console.log('=== 4. ACCOUNT ARCHITECTURE CRUD, CREDENTIAL ENCRYPTION & REASSIGNMENT ===');
  const p1Res = await pacedAdmin('/admin/v1/providers', {
    method: 'POST',
    body: {
      name: 'StagingGroqAccountE2E',
      base_url: 'https://api.groq.com/openai/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
      enabled: true,
      priority: 1,
    },
  });
  assert.equal(p1Res.status, 201, `Create P1 failed: ${p1Res.text}`);
  const p1Id = p1Res.json.data.id;
  created.providerIds.push(p1Id);

  const p2Res = await pacedAdmin('/admin/v1/providers', {
    method: 'POST',
    body: {
      name: 'StagingOpenRouterAccountE2E',
      base_url: 'https://api.openrouter.ai/api/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
      enabled: true,
      priority: 2,
    },
  });
  assert.equal(p2Res.status, 201, `Create P2 failed: ${p2Res.text}`);
  const p2Id = p2Res.json.data.id;
  created.providerIds.push(p2Id);

  const a1Res = await pacedAdmin(`/admin/v1/providers/${p1Id}/accounts`, {
    method: 'POST',
    body: { label: 'Primary Account', owner_note: 'Staging primary', priority: 10, enabled: true },
  });
  assert.equal(a1Res.status, 201, `Create A1 failed: ${a1Res.text}`);
  const a1Id = a1Res.json.data.id;
  created.accountIds.push(a1Id);

  const a2Res = await pacedAdmin(`/admin/v1/providers/${p1Id}/accounts`, {
    method: 'POST',
    body: { label: 'Secondary Account', owner_note: 'Staging secondary', priority: 20, enabled: true },
  });
  assert.equal(a2Res.status, 201, `Create A2 failed: ${a2Res.text}`);
  const a2Id = a2Res.json.data.id;
  created.accountIds.push(a2Id);

  const dupAcct = await pacedAdmin(`/admin/v1/providers/${p1Id}/accounts`, {
    method: 'POST',
    body: { label: 'Primary Account' },
  });
  assert.equal(dupAcct.status, 409, `Expected duplicate account label 409, got ${dupAcct.status}`);

  const b1Res = await pacedAdmin(`/admin/v1/providers/${p2Id}/accounts`, {
    method: 'POST',
    body: { label: 'OpenRouter Account', priority: 10, enabled: true },
  });
  assert.equal(b1Res.status, 201, `Create B1 failed: ${b1Res.text}`);
  const b1Id = b1Res.json.data.id;
  created.accountIds.push(b1Id);

  const c1Res = await pacedAdmin(`/admin/v1/accounts/${a1Id}/credentials`, {
    method: 'POST',
    body: { label: 'staging-dummy-cred', secret: DUMMY_UPSTREAM_SECRET, enabled: true },
  });
  assert.equal(c1Res.status, 201, `Create C1 failed: ${c1Res.text}`);
  const c1Id = c1Res.json.data.id;
  created.credentialIds.push(c1Id);
  assert.equal(c1Res.json.data.account_id, a1Id);
  assert.ok(!c1Res.text.includes(DUMMY_UPSTREAM_SECRET), 'Credential response leaked secret');
  assert.ok(!c1Res.text.includes('encrypted_secret'), 'Credential response leaked encrypted_secret');

  const credList = await pacedAdmin(`/admin/v1/accounts/${a1Id}/credentials`);
  assert.equal(credList.status, 200);
  assert.equal(credList.json.data.length, 1);
  assert.ok(!credList.text.includes(DUMMY_UPSTREAM_SECRET), 'Credential list leaked secret');

  const reassignOk = await pacedAdmin(`/admin/v1/credentials/${c1Id}`, {
    method: 'PATCH',
    body: { account_id: a2Id },
  });
  assert.equal(reassignOk.status, 200, `Credential reassign failed: ${reassignOk.text}`);
  assert.equal(reassignOk.json.data.account_id, a2Id);

  const crossProviderReassign = await pacedAdmin(`/admin/v1/credentials/${c1Id}`, {
    method: 'PATCH',
    body: { account_id: b1Id },
  });
  assert.equal(
    crossProviderReassign.status,
    422,
    `Expected 422 cross-provider credential reassign, got ${crossProviderReassign.status}`,
  );

  console.log('=== 5. MODEL ELIGIBILITY, GUARDED DELETE & STAGE 7A SSRF ALLOWLIST ===');
  const g1Res = await pacedAdmin('/admin/v1/groups', {
    method: 'POST',
    body: {
      public_id: 'staging-account-e2e-grp',
      display_name: 'Staging Account E2E Group',
    },
  });
  assert.equal(g1Res.status, 201, `Create G1 failed: ${g1Res.text}`);
  const g1Id = g1Res.json.data.id;
  created.groupIds.push(g1Id);

  const m1Res = await pacedAdmin('/admin/v1/models', {
    method: 'POST',
    body: {
      provider_id: p1Id,
      group_id: g1Id,
      upstream_model_id: 'llama-3.1-8b-instant',
      display_name: 'Staging E2E Llama',
      cost_class: 'free',
      enabled: true,
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [a2Id],
    },
  });
  assert.equal(m1Res.status, 201, `Create M1 failed: ${m1Res.text}`);
  const m1Id = m1Res.json.data.id;
  created.modelIds.push(m1Id);

  const listModels = await pacedAdmin('/admin/v1/models');
  assert.equal(listModels.status, 200);
  const foundM1 = (listModels.json?.data || []).find((m) => m.id === m1Id);
  assert.ok(foundM1, 'M1 missing from /admin/v1/models');
  assert.equal(foundM1.eligibility_mode, 'selected_accounts');
  assert.deepEqual(foundM1.eligible_account_ids, [a2Id]);

  const unguardedDel = await pacedAdmin(`/admin/v1/accounts/${a2Id}`, { method: 'DELETE' });
  assert.equal(unguardedDel.status, 409, `Expected 409 on unguarded delete, got ${unguardedDel.status}`);

  const restrictAllowlist = await pacedAdmin('/admin/v1/settings', {
    method: 'PATCH',
    body: { updates: { 'security.provider_host_allowlist': ['api.openrouter.ai'] } },
  });
  assert.equal(restrictAllowlist.status, 200);

  const ssrfBlocked = await pacedAdmin(`/admin/v1/models/${m1Id}/test`, { method: 'POST' });
  assert.equal(ssrfBlocked.status, 422, `Expected 422 SSRF block on model test, got ${ssrfBlocked.status}: ${ssrfBlocked.text}`);

  const clearAllowlist = await pacedAdmin('/admin/v1/settings', {
    method: 'PATCH',
    body: { updates: { 'security.provider_host_allowlist': [] } },
  });
  assert.equal(clearAllowlist.status, 200);

  const guardedDel = await pacedAdmin(
    `/admin/v1/accounts/${a2Id}?reassign_to_account_id=${a1Id}&transfer_model_eligibility=true`,
    { method: 'DELETE' },
  );
  assert.equal(guardedDel.status, 200, `Guarded account delete failed: ${guardedDel.text}`);
  created.accountIds = created.accountIds.filter((id) => id !== a2Id);

  const a1Detail = await pacedAdmin(`/admin/v1/accounts/${a1Id}`);
  assert.equal(a1Detail.status, 200);
  assert.equal(a1Detail.json.data.credentials.length, 1);
  assert.equal(a1Detail.json.data.credentials[0].id, c1Id);
  assert.ok(a1Detail.json.data.eligible_model_ids.includes(m1Id));

  console.log('=== 6. ROUTING, USAGE, QUOTAS, BACKUP V2 & D1 BATCH ROLLBACK ===');
  const routePatch = await pacedAdmin('/admin/v1/routing', {
    method: 'PATCH',
    body: { max_per_provider_attempts: 3 },
  });
  assert.equal(routePatch.status, 200);
  assert.equal(routePatch.json.data.max_per_provider_attempts, 3);

  const routeRestore = await pacedAdmin('/admin/v1/routing', {
    method: 'PATCH',
    body: { max_per_provider_attempts: 1 },
  });
  assert.equal(routeRestore.status, 200);

  const usageByAcct = await pacedAdmin('/admin/v1/usage/summary?group_by=account');
  assert.equal(usageByAcct.status, 200);

  const quotas = await pacedAdmin('/admin/v1/quotas');
  assert.equal(quotas.status, 200);

  const exported = await pacedAdmin('/admin/v1/backup/export');
  assert.equal(exported.status, 200, `Backup export failed: ${exported.text}`);
  assert.equal(exported.json?.data?.schema_version, 2);
  assert.equal(exported.json?.data?.credential_restore_supported, false);
  assert.ok(!exported.text.includes(DUMMY_UPSTREAM_SECRET), 'Backup export leaked secret');
  assert.ok(
    (exported.json?.data?.accounts || []).some((a) => a.id === a1Id),
    'Backup v2 export missing account A1',
  );
  assert.ok(
    (exported.json?.data?.model_account_eligibility || []).some(
      (e) => e.model_id === m1Id && e.account_id === a1Id,
    ),
    'Backup v2 export missing model_account_eligibility',
  );

  const auditRes = await pacedAdmin('/admin/v1/audit?limit=15');
  assert.equal(auditRes.status, 200);
  const backupAudit = (auditRes.json?.data?.items || []).find((ev) => ev.action === 'backup.export');
  assert.ok(backupAudit, 'Missing backup.export audit event');
  assert.equal(
    backupAudit.safe_metadata?.schema_version,
    2,
    `Expected backup.export audit schema_version=2, got ${JSON.stringify(backupAudit.safe_metadata)}`,
  );

  const dryImport = await pacedAdmin('/admin/v1/backup/import?dry_run=true', {
    method: 'POST',
    body: exported.json.data,
  });
  assert.equal(dryImport.status, 200, `Backup v2 dry-run failed: ${dryImport.text}`);

  const failBatchImport = await pacedAdmin('/admin/v1/backup/import?dry_run=false', {
    method: 'POST',
    body: {
      schema_version: 2,
      providers: [
        {
          id: 'prov_staging_rollback_probe',
          name: 'StagingShouldRollback',
          base_url: 'https://api.groq.com/openai/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
          enabled: 1,
          priority: 2,
          timeout_ms: 15000,
          fallback_enabled: 1,
        },
      ],
      accounts: [
        {
          id: 'acct_staging_rollback_probe',
          provider_id: 'prov_staging_rollback_probe',
          label: 'Rollback Probe Account',
          owner_note: null,
          priority: 100,
          enabled: 1,
        },
      ],
      fallback_groups: [
        {
          id: 'grp_staging_conflict_id',
          public_id: 'staging-account-e2e-grp',
          display_name: 'Conflict Duplicate Public ID',
          required_capabilities_json: '{"text_chat":true}',
          enabled: 1,
        },
      ],
    },
  });
  assert.notEqual(failBatchImport.status, 200, 'Expected failing backup batch import to reject');

  const provsAfter = await pacedAdmin('/admin/v1/providers');
  assert.equal(provsAfter.status, 200);
  assert.ok(
    !(provsAfter.json?.data || []).some((p) => p.name === 'StagingShouldRollback'),
    'D1 batch rollback failed: StagingShouldRollback persisted',
  );
  const acctsAfter = await pacedAdmin('/admin/v1/accounts');
  assert.equal(acctsAfter.status, 200);
  assert.ok(
    !(acctsAfter.json?.data || []).some((a) => a.id === 'acct_staging_rollback_probe'),
    'D1 batch rollback failed: acct_staging_rollback_probe persisted',
  );

  console.log('=== 7. GATEWAY /v1/models + KV CACHE & CLEAN API DELETION ===');
  const keyRes = await pacedAdmin('/admin/v1/keys', {
    method: 'POST',
    body: { label: 'staging-account-e2e-kv' },
  });
  assert.equal(keyRes.status, 201, `Create gateway key failed: ${keyRes.text}`);
  const gwKeyId = keyRes.json.data.id;
  const gwToken = keyRes.json.data.key;
  created.keyIds.push(gwKeyId);
  assert.ok(gwToken && gwToken.startsWith('rn_'), 'Expected rn_ gateway token');

  const modelsGw = await rawReq('/v1/models', {
    admin: false,
    headers: { authorization: `Bearer ${gwToken}` },
  });
  assert.equal(modelsGw.status, 200, `/v1/models failed: ${modelsGw.text}`);
  assert.ok(
    (modelsGw.json?.data || []).some((item) => item.id === 'staging-account-e2e-grp'),
    '/v1/models missing staging-account-e2e-grp',
  );

  const kvRead = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${KV_NAMESPACE_ID}/values/models%3Apublic%3Av1`,
    { headers: { authorization: `Bearer ${CF_API_TOKEN}` } },
  );
  const kvVal = await kvRead.text();
  assert.equal(kvRead.status, 200, `Expected KV models:public:v1, got ${kvRead.status}: ${kvVal}`);
  assert.ok(kvVal.includes('"object":"list"'), 'KV models:public:v1 missing list payload');

  // Clean up via API so delete routes are also verified live
  const delKey = await pacedAdmin(`/admin/v1/keys/${gwKeyId}`, { method: 'DELETE' });
  assert.equal(delKey.status, 200);
  created.keyIds = [];

  const delM1 = await pacedAdmin(`/admin/v1/models/${m1Id}`, { method: 'DELETE' });
  assert.equal(delM1.status, 200);
  created.modelIds = [];

  const delC1 = await pacedAdmin(`/admin/v1/credentials/${c1Id}`, { method: 'DELETE' });
  assert.equal(delC1.status, 200);
  created.credentialIds = [];

  const delA1 = await pacedAdmin(`/admin/v1/accounts/${a1Id}?confirm_last_account=true`, {
    method: 'DELETE',
  });
  assert.equal(delA1.status, 200);

  const delB1 = await pacedAdmin(`/admin/v1/accounts/${b1Id}?confirm_last_account=true`, {
    method: 'DELETE',
  });
  assert.equal(delB1.status, 200);
  created.accountIds = [];

  const delP1 = await pacedAdmin(`/admin/v1/providers/${p1Id}`, { method: 'DELETE' });
  assert.equal(delP1.status, 200);
  const delP2 = await pacedAdmin(`/admin/v1/providers/${p2Id}`, { method: 'DELETE' });
  assert.equal(delP2.status, 200);
  created.providerIds = [];

  const delG1 = await pacedAdmin(`/admin/v1/groups/${g1Id}`, { method: 'DELETE' });
  assert.equal(delG1.status, 200);
  created.groupIds = [];

  const restoreSettings = await pacedAdmin('/admin/v1/settings', {
    method: 'PATCH',
    body: {
      updates: {
        'gateway.default_rate_limit_per_min': 60,
        'admin.default_rate_limit_per_min': 120,
        'security.provider_host_allowlist': [],
      },
    },
  });
  assert.equal(restoreSettings.status, 200);

  console.log('ALL_STAGING_ACCOUNT_E2E_CHECKS_PASSED');
}

main().catch(async (err) => {
  console.error('STAGING_ACCOUNT_E2E_FAILED:', err);
  await bestEffortCleanup();
  process.exit(1);
});
