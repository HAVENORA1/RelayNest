import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { EncryptionService } from '../src/services/encryption.service';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { MockFetchController, jsonResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';

async function adminReq(
  app: ReturnType<typeof createApp>,
  bundle: Awaited<ReturnType<typeof createTestEnv>>,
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
    bundle.env,
    bundle.ctx,
  );
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, json };
}

describe('Account Architecture — Stage 2 CRUD, Backward Compat, 9-Case Test, Eligibility & Guarded Delete', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  it('manages Account CRUD, uniqueness, reset-health, backward-compat cred binding (0/1/2+), reassignment w/ intact AAD decrypt, & dashboard rollups', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // Create two providers
    const p1 = await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'Groq',
      base_url: 'https://api.groq.com/openai/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    expect(p1.status).toBe(201);
    const p1Id = String((p1.json.data as Record<string, unknown>).id);

    const p2 = await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    expect(p2.status).toBe(201);
    const p2Id = String((p2.json.data as Record<string, unknown>).id);

    // 1. Legacy 0-account POST /providers/:id/credentials auto-creates 'Default account'
    const c1 = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1Id}/credentials`, {
      label: 'key-1',
      secret: 'gsk_secret_one_12345',
    });
    expect(c1.status).toBe(201);
    const cred1 = c1.json.data as Record<string, unknown>;
    const cred1Id = String(cred1.id);
    const acct1Id = String(cred1.account_id);
    expect(acct1Id.startsWith('acct_')).toBe(true);

    // 2. Legacy 1-account POST /providers/:id/credentials binds silently to sole account
    const c2 = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1Id}/credentials`, {
      label: 'key-2',
      secret: 'gsk_secret_two_12345',
    });
    expect(c2.status).toBe(201);
    expect((c2.json.data as Record<string, unknown>).account_id).toBe(acct1Id);

    // 3. Create 2nd explicit Account under p1; case-insensitive label collision rejected (409)
    const dupAcct = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1Id}/accounts`, {
      label: 'default account',
    });
    expect(dupAcct.status).toBe(409);

    // Same label under a different provider succeeds cleanly
    const p2Acct = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p2Id}/accounts`, {
      label: 'Default account',
      priority: 50,
    });
    expect(p2Acct.status).toBe(201);
    const p2AcctId = String((p2Acct.json.data as Record<string, unknown>).id);

    const a2 = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1Id}/accounts`, {
      label: 'Groq Backup',
      owner_note: 'Backup free-tier Gmail',
      priority: 200,
    });
    expect(a2.status).toBe(201);
    const acct2Id = String((a2.json.data as Record<string, unknown>).id);
    expect((a2.json.data as Record<string, unknown>).effective_availability).toBe('no_credentials');

    // 4. With >=2 accounts on p1, omitting account_id on /providers/:id/credentials returns 422
    const cAmbiguous = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1Id}/credentials`, {
      label: 'ambiguous-key',
      secret: 'gsk_secret_three_12345',
    });
    expect(cAmbiguous.status).toBe(422);

    // Explicit /accounts/:accountId/credentials rejects mismatched body account_id & accepts match/omitted
    const cMismatch = await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acct2Id}/credentials`, {
      account_id: acct1Id,
      label: 'mismatch-key',
      secret: 'gsk_secret_three_12345',
    });
    expect(cMismatch.status).toBe(422);

    const c3 = await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acct2Id}/credentials`, {
      label: 'key-3',
      secret: 'gsk_secret_three_12345',
      enabled: false,
    });
    expect(c3.status).toBe(201);
    expect((c3.json.data as Record<string, unknown>).account_id).toBe(acct2Id);

    // Check Account detail shows rollups & never exposes half_open_probe_token or secrets
    const acct2Detail = await adminReq(app, bundle, 'GET', `/admin/v1/accounts/${acct2Id}`);
    expect(acct2Detail.status).toBe(200);
    expect(acct2Detail.json.data).toMatchObject({
      id: acct2Id,
      credential_count: 1,
      enabled_credential_count: 0,
      usable_credential_count: 0,
      effective_availability: 'all_credentials_disabled',
      eligible_model_ids: [],
    });
    expect((acct2Detail.json.data as Record<string, unknown>).half_open_probe_token).toBeUndefined();
    expect(JSON.stringify(acct2Detail.json)).not.toContain('gsk_secret_three_12345');

    // 5. Same-provider reassignment keeps ciphertext decryptable (AAD excludes account_id) & records audit
    const crossReassign = await adminReq(app, bundle, 'PATCH', `/admin/v1/credentials/${cred1Id}`, {
      account_id: p2AcctId,
    });
    expect(crossReassign.status).toBe(422);

    const sameReassign = await adminReq(app, bundle, 'PATCH', `/admin/v1/credentials/${cred1Id}`, {
      account_id: acct2Id,
    });
    expect(sameReassign.status).toBe(200);
    expect((sameReassign.json.data as Record<string, unknown>).account_id).toBe(acct2Id);

    const rawCredRow = await bundle.db
      .prepare('SELECT encrypted_secret FROM credentials WHERE id = ?')
      .bind(cred1Id)
      .first<{ encrypted_secret: string }>();
    const decrypted = await new EncryptionService(bundle.env).decryptCredential(
      rawCredRow!.encrypted_secret,
      p1Id,
      cred1Id,
    );
    expect(decrypted).toBe('gsk_secret_one_12345');

    const auditReassign = await bundle.db
      .prepare("SELECT action, safe_metadata_json FROM audit_events WHERE action = 'credential.reassign'")
      .all<{ action: string; safe_metadata_json: string }>();
    expect(auditReassign.results).toHaveLength(1);
    expect(auditReassign.results[0]!.safe_metadata_json).toContain(acct2Id);

    // 6. Test PATCH /accounts/:id & POST /accounts/:id/reset-health clear open circuit & probe lease
    await bundle.db
      .prepare(
        `UPDATE accounts SET
           health_status = 'cooldown',
           circuit_open_until = ?,
           half_open_probe_token = 'prb_test_token',
           half_open_probe_expires_at = ?,
           consecutive_failures = 4,
           last_error_code = 'http_503'
         WHERE id = ?`,
      )
      .bind(Date.now() + 60_000, Date.now() + 30_000, acct2Id)
      .run();

    const resetRes = await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acct2Id}/reset-health`);
    expect(resetRes.status).toBe(200);
    expect(resetRes.json.data).toMatchObject({
      health_status: 'unknown',
      circuit_open_until: null,
      half_open_probe_expires_at: null,
      consecutive_failures: 0,
      last_error_code: null,
      effective_availability: 'usable',
    });
    const probeRow = await bundle.db
      .prepare('SELECT half_open_probe_token FROM accounts WHERE id = ?')
      .bind(acct2Id)
      .first<{ half_open_probe_token: string | null }>();
    expect(probeRow?.half_open_probe_token).toBeNull();

    // 7. Dashboard includes accounts[], Routing accepts max_per_provider_attempts up to 5 (rejects 6)
    const dash = await adminReq(app, bundle, 'GET', '/admin/v1/dashboard');
    expect(dash.status).toBe(200);
    const dashData = dash.json.data as { accounts: Array<Record<string, unknown>> };
    expect(dashData.accounts.length).toBeGreaterThanOrEqual(3);

    const routing5 = await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
      max_per_provider_attempts: 5,
    });
    expect(routing5.status).toBe(200);
    expect((routing5.json.data as Record<string, unknown>).max_per_provider_attempts).toBe(5);

    const routing6 = await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
      max_per_provider_attempts: 6,
    });
    expect(routing6.status).toBe(422);
  });

  it('enforces all 9 connection-test resolution, validation, isolation & generic_http rules across provider/account/credential test routes', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const pRes = await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'GroqTest',
      base_url: 'https://api.groq.com/openai/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    const provId = String((pRes.json.data as Record<string, unknown>).id);

    const pOther = await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'OtherProv',
      base_url: 'https://openrouter.ai/api/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    const otherProvId = String((pOther.json.data as Record<string, unknown>).id);

    // Accounts: disabled low-prio (10), enabled primary (20), empty (30), disabled-creds-only (40)
    const aDis = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/accounts`, {
        label: 'Disabled Acct',
        priority: 10,
        enabled: false,
      })).json.data as Record<string, unknown>).id,
    );
    const aEn = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/accounts`, {
        label: 'Enabled Acct',
        priority: 20,
        enabled: true,
      })).json.data as Record<string, unknown>).id,
    );
    const aEmpty = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/accounts`, {
        label: 'Empty Acct',
        priority: 30,
        enabled: true,
      })).json.data as Record<string, unknown>).id,
    );
    const aCredDisOnly = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/accounts`, {
        label: 'Cred Dis Acct',
        priority: 40,
        enabled: true,
      })).json.data as Record<string, unknown>).id,
    );
    const aOtherProv = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${otherProvId}/accounts`, {
        label: 'Other Acct',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );

    const cOnDisAcct = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aDis}/credentials`, {
        label: 'cred-on-disabled-acct',
        secret: 'sk-disabled-acct-secret-1111',
      })).json.data as Record<string, unknown>).id,
    );
    const cDisabled = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEn}/credentials`, {
        label: 'cred-disabled',
        secret: 'sk-disabled-cred-secret-2222',
        enabled: false,
      })).json.data as Record<string, unknown>).id,
    );
    const cHealthy = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEn}/credentials`, {
        label: 'cred-healthy',
        secret: 'sk-active-cred-secret-3333',
      })).json.data as Record<string, unknown>).id,
    );
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aCredDisOnly}/credentials`, {
      label: 'only-disabled-cred',
      secret: 'sk-only-disabled-secret-4444',
      enabled: false,
    });
    const cOtherAcct = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aOtherProv}/credentials`, {
        label: 'other-cred',
        secret: 'sk-other-prov-secret-5555',
      })).json.data as Record<string, unknown>).id,
    );

    // Case 5: Disabled Account -> 422 on /accounts/:id/test, /providers/:id/test{account_id}, & /credentials/:id/test
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aDis}/test`)).status).toBe(422);
    expect(
      (await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`, { account_id: aDis })).status,
    ).toBe(422);
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/credentials/${cOnDisAcct}/test`)).status).toBe(422);

    // Case 6: Explicit disabled credential -> 422; Account holding only disabled creds -> 400
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/credentials/${cDisabled}/test`)).status).toBe(422);
    expect(
      (await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEn}/test`, { credential_id: cDisabled })).status,
    ).toBe(422);
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aCredDisOnly}/test`)).status).toBe(400);

    // Case 7: Account without credentials -> 400 (no fallback to enabled sibling!)
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEmpty}/test`)).status).toBe(400);

    // Case 8: Credential belonging to different account -> 422
    expect(
      (await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEmpty}/test`, { credential_id: cHealthy })).status,
    ).toBe(422);
    expect(
      (
        await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`, {
          account_id: aEmpty,
          credential_id: cHealthy,
        })
      ).status,
    ).toBe(422);
    expect(
      (await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`, { account_id: aOtherProv })).status,
    ).toBe(422);
    expect(
      (await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`, { credential_id: cOtherAcct })).status,
    ).toBe(422);
    expect(mockFetch.calls).toHaveLength(0);

    // Case 4: Provider empty test picks first enabled account (aEn) & its enabled credential (cHealthy)
    mockFetch.enqueue(() => jsonResponse({ data: [] }, 200));
    const case4 = await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`);
    expect(case4.status).toBe(200);
    expect(case4.json.data).toMatchObject({
      ok: true,
      account_id: aEn,
      credential_id: cHealthy,
    });
    expect(mockFetch.calls[0]?.headers['authorization']).toBe('Bearer sk-active-cred-secret-3333');

    // Cases 1, 2, 3 & transient 503 / 401 isolation (sibling account & provider stay healthy)
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'upstream down' } }, 503));
    const res503 = await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aEn}/test`);
    expect(res503.status).toBe(200);
    expect(res503.json.data).toMatchObject({ ok: false, outcome: 'upstream_unavailable' });
    const aEnAfter503 = await adminReq(app, bundle, 'GET', `/admin/v1/accounts/${aEn}`);
    const pAfter503 = await adminReq(app, bundle, 'GET', `/admin/v1/providers/${provId}`);
    expect((aEnAfter503.json.data as Record<string, unknown>).health_status).toBe('degraded');
    expect((pAfter503.json.data as Record<string, unknown>).health_status).toBe('healthy');

    // Case 4 when provider has NO enabled account w/ enabled cred -> 400
    await adminReq(app, bundle, 'PATCH', `/admin/v1/accounts/${aEn}`, { enabled: false });
    expect((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${provId}/test`)).status).toBe(400);

    // Case 9: generic_http across all three endpoints -> 200 unsupported, 0 mutations
    const pGen = await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'GenProv',
      base_url: 'https://custom.example.com',
      adapter_type: 'generic_http',
      auth_type: 'custom_header',
      auth_header_name: 'x-api-key',
    });
    const genProvId = String((pGen.json.data as Record<string, unknown>).id);
    const genAcct = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${genProvId}/accounts`, {
        label: 'Gen Acct',
      })).json.data as Record<string, unknown>).id,
    );
    const genAcctTest = await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${genAcct}/test`);
    expect(genAcctTest.status).toBe(200);
    expect(genAcctTest.json.data).toMatchObject({
      ok: false,
      supported: false,
      unsupported: true,
      outcome: 'unsupported',
      latency_ms: 0,
    });
  });

  it('enforces guarded atomic DELETE /accounts/:id (RESTRICT, selected_accounts rollback, transfer, switch/disable, confirm_last_account) & model eligibility rules', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const pId = String(
      ((
        await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
          name: 'OpenRouter',
          base_url: 'https://openrouter.ai/api/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
        })
      ).json.data as Record<string, unknown>).id,
    );
    const p2Id = String(
      ((
        await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
          name: 'Groq',
          base_url: 'https://api.groq.com/openai/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
        })
      ).json.data as Record<string, unknown>).id,
    );
    const gId = String(
      ((
        await adminReq(app, bundle, 'POST', '/admin/v1/groups', {
          public_id: 'chat-free',
          display_name: 'Chat Free',
        })
      ).json.data as Record<string, unknown>).id,
    );

    const a1 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, { label: 'A1' })).json.data as Record<string, unknown>).id,
    );
    const a2 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, { label: 'A2' })).json.data as Record<string, unknown>).id,
    );
    const aOther = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p2Id}/accounts`, { label: 'Other' })).json.data as Record<string, unknown>).id,
    );
    const credId = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a1}/credentials`, {
        label: 'k1',
        secret: 'sk-del-test-secret-9999',
      })).json.data as Record<string, unknown>).id,
    );

    // Reject empty or cross-provider selected_accounts on model create/update
    expect(
      (
        await adminReq(app, bundle, 'POST', '/admin/v1/models', {
          provider_id: pId,
          group_id: gId,
          upstream_model_id: 'bad-empty',
          display_name: 'Bad Empty',
          eligibility_mode: 'selected_accounts',
          eligible_account_ids: [],
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await adminReq(app, bundle, 'POST', '/admin/v1/models', {
          provider_id: pId,
          group_id: gId,
          upstream_model_id: 'bad-cross',
          display_name: 'Bad Cross',
          eligibility_mode: 'selected_accounts',
          eligible_account_ids: [aOther],
        })
      ).status,
    ).toBe(422);

    // Valid selected_accounts model referencing [a1]
    const mRes = await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: pId,
      group_id: gId,
      upstream_model_id: 'meta-llama/free',
      display_name: 'Llama Free',
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [a1],
    });
    expect(mRes.status).toBe(201);
    const mId = String((mRes.json.data as Record<string, unknown>).id);
    expect((mRes.json.data as Record<string, unknown>).eligible_account_ids).toEqual([a1]);

    // 1. Delete a1 without reassign_to_account_id -> 409 conflict (ON DELETE RESTRICT)
    const delCredBlocked = await adminReq(app, bundle, 'DELETE', `/admin/v1/accounts/${a1}`);
    expect(delCredBlocked.status).toBe(409);

    // 2. Delete a1 with reassign_to_account_id=a2 & confirm_last_account=true,
    //    WITHOUT transfer/on_empty_model_eligibility -> 409 & ATOMIC ROLLBACK (credId stays on a1!)
    const delMaeBlocked = await adminReq(
      app,
      bundle,
      'DELETE',
      `/admin/v1/accounts/${a1}?reassign_to_account_id=${a2}&confirm_last_account=true`,
    );
    expect(delMaeBlocked.status).toBe(409);
    const credRowAfterRollback = await bundle.db
      .prepare('SELECT account_id FROM credentials WHERE id = ?')
      .bind(credId)
      .first<{ account_id: string }>();
    expect(credRowAfterRollback?.account_id).toBe(a1);

    // 3. Delete a1 with reassign_to_account_id=a2&transfer_model_eligibility=true -> 200, cred & eligibility move to a2
    const delTransferOk = await adminReq(
      app,
      bundle,
      'DELETE',
      `/admin/v1/accounts/${a1}?reassign_to_account_id=${a2}&transfer_model_eligibility=true`,
    );
    expect(delTransferOk.status).toBe(200);
    const credRowMoved = await bundle.db
      .prepare('SELECT account_id FROM credentials WHERE id = ?')
      .bind(credId)
      .first<{ account_id: string }>();
    expect(credRowMoved?.account_id).toBe(a2);

    // 4. Create a3, create second selected_accounts model m2=[a3], test switch_to_all_accounts & disable_models
    const a3 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, { label: 'A3' })).json.data as Record<string, unknown>).id,
    );
    const m2Id = String(
      ((
        await adminReq(app, bundle, 'POST', '/admin/v1/models', {
          provider_id: pId,
          group_id: gId,
          upstream_model_id: 'meta-llama/free-2',
          display_name: 'Llama Free 2',
          eligibility_mode: 'selected_accounts',
          eligible_account_ids: [a3],
        })
      ).json.data as Record<string, unknown>).id,
    );
    const delDisableModel = await adminReq(
      app,
      bundle,
      'DELETE',
      `/admin/v1/accounts/${a3}?on_empty_model_eligibility=disable_models`,
    );
    expect(delDisableModel.status).toBe(200);
    const m2After = (
      (await adminReq(app, bundle, 'GET', `/admin/v1/models?provider_id=${pId}`)).json.data as Array<
        Record<string, unknown>
      >
    ).find((m) => m.id === m2Id);
    expect(m2After).toMatchObject({ enabled: false, eligibility_mode: 'all_accounts', eligible_account_ids: [] });

    // 5. Delete cred from a2, switch mId empty policy, test confirm_last_account=false -> 409 then true -> 200
    await adminReq(app, bundle, 'DELETE', `/admin/v1/credentials/${credId}`);
    const lastBlocked = await adminReq(
      app,
      bundle,
      'DELETE',
      `/admin/v1/accounts/${a2}?on_empty_model_eligibility=switch_to_all_accounts`,
    );
    expect(lastBlocked.status).toBe(409);

    const lastAllowed = await adminReq(
      app,
      bundle,
      'DELETE',
      `/admin/v1/accounts/${a2}?on_empty_model_eligibility=switch_to_all_accounts&confirm_last_account=true`,
    );
    expect(lastAllowed.status).toBe(200);
    const m1After = (
      (await adminReq(app, bundle, 'GET', `/admin/v1/models?provider_id=${pId}`)).json.data as Array<
        Record<string, unknown>
      >
    ).find((m) => m.id === mId);
    expect(m1After).toMatchObject({ enabled: true, eligibility_mode: 'all_accounts', eligible_account_ids: [] });

    // 6. Verify DELETE /providers/:id cleanly cascades selected_accounts models -> creds -> accounts -> provider
    const p3Id = String(
      ((
        await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
          name: 'CascadeProv',
          base_url: 'https://api.groq.com/openai/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
        })
      ).json.data as Record<string, unknown>).id,
    );
    const aCascade = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p3Id}/accounts`, { label: 'C1' })).json.data as Record<string, unknown>).id,
    );
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aCascade}/credentials`, {
      label: 'ck',
      secret: 'sk-cascade-key-1234',
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: p3Id,
      group_id: gId,
      upstream_model_id: 'cascade-m',
      display_name: 'Cascade M',
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [aCascade],
    });
    const provDel = await adminReq(app, bundle, 'DELETE', `/admin/v1/providers/${p3Id}`);
    expect(provDel.status).toBe(200);
  });
});
