import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { AccountsRepository } from '../src/repositories/accounts.repository';
import { ProvidersRepository } from '../src/repositories/providers.repository';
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
  return { status: res.status, json };
}

function chatJson(reply: string) {
  return jsonResponse(
    {
      id: 'cmpl_test',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    },
    200,
  );
}

describe('Account Architecture — Stage 3 Routing, Fairness, Isolation, Half-Open Leases & KV Availability', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function seedGatewayKey(
    app: ReturnType<typeof createApp>,
    bundle: Awaited<ReturnType<typeof createTestEnv>>,
  ): Promise<string> {
    const kRes = await adminReq(app, bundle, 'POST', '/admin/v1/keys', { label: 'test-client' });
    return String((kRes.json.data as Record<string, unknown>).key);
  }

  it('prevents concurrent half-open probe thundering herd, recovers expired crash leases, fences stale tokens, and releases on 401/429', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const gwKey = await seedGatewayKey(app, bundle);
    const accountsRepo = new AccountsRepository(bundle.db);

    const pId = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
        name: 'Groq',
        base_url: 'https://api.groq.com/openai/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
      })).json.data as Record<string, unknown>).id,
    );
    const gId = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/groups', {
        public_id: 'fast-free',
        display_name: 'Fast Free',
      })).json.data as Record<string, unknown>).id,
    );

    const a1 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'A1',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );
    const a2 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'A2',
        priority: 20,
      })).json.data as Record<string, unknown>).id,
    );
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a1}/credentials`, {
      label: 'k1',
      secret: 'gsk_a1_key_1234',
    });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a2}/credentials`, {
      label: 'k2',
      secret: 'gsk_a2_key_1234',
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: pId,
      group_id: gId,
      upstream_model_id: 'llama-3.3-70b',
      display_name: 'Llama 3.3',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
      max_per_provider_attempts: 2,
      circuit_cooldown_seconds: 60,
    });

    // Put Account A1 into expired cooldown so it requires half-open probe
    const past = Date.now() - 10_000;
    await bundle.db
      .prepare(
        `UPDATE accounts SET health_status = 'cooldown', circuit_open_until = ?, consecutive_failures = 5 WHERE id = ?`,
      )
      .bind(past, a1)
      .run();

    // Concurrent Worker 1 & Worker 2: Worker 1 pauses mid-fetch while acquiring A1's probe lease;
    // Worker 2 must NOT probe A1 simultaneously and instead routes cleanly to sibling Account A2!
    let resolveProbeFetch!: (res: Response) => void;
    let probeAuthHeader: string | undefined;
    mockFetch.enqueue(
      (_url, init) =>
        new Promise<Response>((resolve) => {
          probeAuthHeader = new Headers(init?.headers).get('authorization') ?? undefined;
          resolveProbeFetch = resolve;
        }),
    );
    let secondCallAuth: string | undefined;
    mockFetch.enqueue((_url, init) => {
      secondCallAuth = new Headers(init?.headers).get('authorization') ?? undefined;
      return chatJson('from-a2');
    });

    const pWorker1 = app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi 1' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    // Allow Worker 1 to reach fetch() and lock A1's probe lease
    await new Promise((r) => setTimeout(r, 30));

    const midRow = await accountsRepo.findById(a1);
    expect(midRow?.half_open_probe_token).toMatch(/^prb_/);
    expect(midRow?.half_open_probe_expires_at).toBeGreaterThan(Date.now());

    const resWorker2 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi 2' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(resWorker2.status).toBe(200);
    expect(probeAuthHeader).toBe('Bearer gsk_a1_key_1234');
    expect(secondCallAuth).toBe('Bearer gsk_a2_key_1234');

    // Now simulate Worker 1 half-open probe 503 failure -> clears probe lease & doubles cooldown (2x 60s = 120s)
    resolveProbeFetch(jsonResponse({ error: { message: 'still failing' } }, 503));
    mockFetch.enqueue(() => chatJson('fallback-a2-after-a1-probe-fail'));
    const resWorker1 = await pWorker1;
    expect(resWorker1.status).toBe(200);

    const a1After503 = await accountsRepo.findById(a1);
    expect(a1After503?.health_status).toBe('cooldown');
    expect(a1After503?.half_open_probe_token).toBeNull();
    expect(a1After503?.half_open_probe_expires_at).toBeNull();
    expect(Number(a1After503?.circuit_open_until)).toBeGreaterThan(Date.now() + 90_000);

    // Crashed Worker lease expiry + stale-token fencing check
    await bundle.db
      .prepare(
        `UPDATE accounts SET
           health_status = 'cooldown',
           circuit_open_until = ?,
           half_open_probe_token = 'prb_crashed_worker',
           half_open_probe_expires_at = ?
         WHERE id = ?`,
      )
      .bind(past, past + 1000, a1)
      .run();

    // New Worker steals expired lease & acquires fresh token
    const newToken = await accountsRepo.tryAcquireHalfOpenProbe(a1, Date.now(), 20_000);
    expect(newToken).toMatch(/^prb_/);
    expect(newToken).not.toBe('prb_crashed_worker');

    // Stale token MUST NOT clear new owner's state or circuit
    const staleResetApplied = await accountsRepo.resetHealthOnSuccess(a1, Date.now(), 'prb_crashed_worker');
    expect(staleResetApplied).toBe(false);
    const staleFailApplied = await accountsRepo.recordHalfOpenFailureAtomic(a1, 'prb_crashed_worker', {
      now: Date.now(),
      circuitCooldownMs: 60_000,
      maxCircuitCooldownMs: 3600_000,
      errorCode: 'http_503',
    });
    expect(staleFailApplied).toBeNull();
    expect((await accountsRepo.findById(a1))?.half_open_probe_token).toBe(newToken);

    // Add 2nd key to A1 and verify 401 during half-open releases probe lease so sibling key can still execute
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a1}/credentials`, {
      label: 'k1-backup',
      secret: 'gsk_a1_key_backup_1234',
    });
    await bundle.db
      .prepare(
        `UPDATE accounts SET
           health_status = 'cooldown',
           circuit_open_until = ?,
           half_open_probe_token = NULL,
           half_open_probe_expires_at = NULL
         WHERE id = ?`,
      )
      .bind(past, a1)
      .run();
    // Temporarily disable A2 so retry hits A1's 2nd credential after 401 on k1
    await adminReq(app, bundle, 'PATCH', `/admin/v1/accounts/${a2}`, { enabled: false });
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'bad key 1' } }, 401));
    mockFetch.enqueue(() => chatJson('ok-with-a1-backup-key'));

    const res401ThenOk = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'recover' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res401ThenOk.status).toBe(200);
    const a1Recovered = await accountsRepo.findById(a1);
    expect(a1Recovered?.health_status).toBe('healthy');
    expect(a1Recovered?.circuit_open_until).toBeNull();
    expect(a1Recovered?.half_open_probe_token).toBeNull();
  });

  it('isolates 429 & single-account 5xx from Provider circuit, escalates ONLY when ALL circuit-capable accounts open, and maintains GET /v1/models + KV cache parity', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const gwKey = await seedGatewayKey(app, bundle);
    const providersRepo = new ProvidersRepository(bundle.db);
    const accountsRepo = new AccountsRepository(bundle.db);

    const pId = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
        name: 'GroqIso',
        base_url: 'https://api.groq.com/openai/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
      })).json.data as Record<string, unknown>).id,
    );
    const gId = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/groups', {
        public_id: 'iso-free',
        display_name: 'Iso Free',
      })).json.data as Record<string, unknown>).id,
    );

    const a1 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'Acct 1',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );
    const a2 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'Acct 2',
        priority: 20,
      })).json.data as Record<string, unknown>).id,
    );
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a1}/credentials`, {
      label: 'k1',
      secret: 'sk_iso_1',
    });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${a2}/credentials`, {
      label: 'k2',
      secret: 'sk_iso_2',
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: pId,
      group_id: gId,
      upstream_model_id: 'llama-3.3-70b',
      display_name: 'Llama Iso',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
      max_total_attempts: 2,
      max_per_provider_attempts: 2,
      circuit_failure_threshold: 2,
      circuit_cooldown_seconds: 120,
    });

    // Warm /v1/models KV cache -> lists 'iso-free'
    const modelsBefore = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${gwKey}` } },
      bundle.env,
      bundle.ctx,
    );
    const listBefore = ((await modelsBefore.json()) as { data: Array<{ id: string }> }).data.map((d) => d.id);
    expect(listBefore).toContain('iso-free');

    // 1. 429 on Acct 1 + Acct 2 must NEVER open Account or Provider circuit
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'rl 1' } }, 429));
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'rl 2' } }, 429));
    const rlRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'iso-free', messages: [{ role: 'user', content: 'rl test' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(rlRes.status).toBe(502);
    expect((await accountsRepo.findById(a1))?.circuit_open_until).toBeNull();
    expect((await accountsRepo.findById(a2))?.circuit_open_until).toBeNull();
    expect((await providersRepo.findById(pId))?.circuit_open_until).toBeNull();

    // Clear cred cooldowns for 5xx test
    await bundle.db.prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL, consecutive_failures = 0").run();

    // 2. Acct 1 suffers 2 consecutive 503s (trips Account circuit) while Acct 2 wins Attempt 2 cleanly -> Provider STAYS healthy!
    for (let i = 0; i < 2; i++) {
      mockFetch.enqueue(() => jsonResponse({ error: { message: 'a1 down' } }, 503));
      mockFetch.enqueue(() => chatJson(`a2-ok-${i}`));
      const r = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'iso-free', messages: [{ role: 'user', content: 'iso' }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(r.status).toBe(200);
    }
    expect((await accountsRepo.findById(a1))?.health_status).toBe('cooldown');
    expect((await accountsRepo.findById(a2))?.health_status).toBe('healthy');
    expect((await providersRepo.findById(pId))?.health_status).toBe('healthy');
    expect((await providersRepo.findById(pId))?.circuit_open_until).toBeNull();

    // 3. Now Acct 2 suffers 2 consecutive 503s -> ALL circuit-capable accounts open -> Provider escalates immediately!
    for (let i = 0; i < 2; i++) {
      mockFetch.enqueue(() => jsonResponse({ error: { message: 'a2 down' } }, 503));
      const r = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'iso-free', messages: [{ role: 'user', content: 'outage' }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(r.status).toBe(502);
    }
    const a2Open = await accountsRepo.findById(a2);
    const provEscalated = await providersRepo.findById(pId);
    expect(a2Open?.health_status).toBe('cooldown');
    expect(provEscalated?.health_status).toBe('cooldown');
    expect(provEscalated?.circuit_open_until).not.toBeNull();

    // 4. Runtime 401 on last valid cred invalidates KV /v1/models cache and hides group from /v1/models
    await bundle.db.prepare("UPDATE providers SET health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0 WHERE id = ?").bind(pId).run();
    await bundle.db.prepare("UPDATE accounts SET health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0 WHERE id IN (?, ?)").bind(a1, a2).run();
    await adminReq(app, bundle, 'PATCH', `/admin/v1/accounts/${a1}`, { enabled: false });

    mockFetch.enqueue(() => jsonResponse({ error: { message: 'revoked' } }, 401));
    const res401 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'iso-free', messages: [{ role: 'user', content: 'auth err' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res401.status).toBe(502);

    const modelsAfterInvalid = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${gwKey}` } },
      bundle.env,
      bundle.ctx,
    );
    const listAfter = ((await modelsAfterInvalid.json()) as { data: Array<{ id: string }> }).data.map((d) => d.id);
    expect(listAfter).not.toContain('iso-free');
  });

  it('enforces Account-first round_robin 50/50 & 33/33/33 fairness across multi-cred and multi-model Accounts plus selected_accounts eligibility filtering', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const gwKey = await seedGatewayKey(app, bundle);

    // P1 holds Account A (3 creds, 2 models m1 & m2) + Account B (1 cred, 1 model m3)
    // P2 holds Account C (1 cred, 1 model m4) sharing the same group!
    const p1 = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
        name: 'Prov1',
        base_url: 'https://api1.example.com/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );
    const p2 = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
        name: 'Prov2',
        base_url: 'https://api2.example.com/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 20,
      })).json.data as Record<string, unknown>).id,
    );
    const gId = String(
      ((await adminReq(app, bundle, 'POST', '/admin/v1/groups', {
        public_id: 'fair-free',
        display_name: 'Fair Free',
      })).json.data as Record<string, unknown>).id,
    );

    const acctA = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1}/accounts`, {
        label: 'Acct A',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );
    const acctB = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p1}/accounts`, {
        label: 'Acct B',
        priority: 20,
      })).json.data as Record<string, unknown>).id,
    );
    const acctC = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${p2}/accounts`, {
        label: 'Acct C',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );

    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctA}/credentials`, { label: 'ak1', secret: 'sk_A_1' });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctA}/credentials`, { label: 'ak2', secret: 'sk_A_2' });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctA}/credentials`, { label: 'ak3', secret: 'sk_A_3' });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctB}/credentials`, { label: 'bk1', secret: 'sk_B_1' });
    await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctC}/credentials`, { label: 'ck1', secret: 'sk_C_1' });

    // m1 & m2 restricted to acctA ONLY; m3 restricted to acctB ONLY; m4 on P2 all_accounts
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: p1,
      group_id: gId,
      upstream_model_id: 'model-a-1',
      display_name: 'M A1',
      cost_class: 'free',
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [acctA],
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: p1,
      group_id: gId,
      upstream_model_id: 'model-a-2',
      display_name: 'M A2',
      cost_class: 'free',
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [acctA],
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: p1,
      group_id: gId,
      upstream_model_id: 'model-b-1',
      display_name: 'M B1',
      cost_class: 'free',
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [acctB],
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: p2,
      group_id: gId,
      upstream_model_id: 'model-c-1',
      display_name: 'M C1',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });

    await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
      selection_strategy: 'round_robin',
      max_total_attempts: 4,
      max_per_provider_attempts: 3,
    });

    // Across 6 requests with round_robin, primary selection MUST visit A, B, C cleanly (33.3% each, never skewed by A's 3 keys or 2 models!)
    const pickedAuths: string[] = [];
    for (let i = 0; i < 6; i++) {
      mockFetch.enqueue(() => chatJson(`rr-${i}`));
      const r = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fair-free', messages: [{ role: 'user', content: `hi ${i}` }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(r.status).toBe(200);
      pickedAuths.push(mockFetch.calls[i]!.headers['authorization']!);
    }

    expect(pickedAuths.map((h) => h.replace(/^Bearer sk_([A-C])_\d+$/, '$1'))).toEqual([
      'A',
      'B',
      'C',
      'A',
      'B',
      'C',
    ]);
    // Inside Account A, credential diversity rotates distinct unused keys across visits
    expect(pickedAuths[0]).not.toBe(pickedAuths[3]);

    // Wave emission check: when Account A wins RR primary and fails 503, Wave 0 emits B & C BEFORE retrying A's secondary credentials/models!
    await bundle.db.prepare('DELETE FROM rotation_state').run();
    const waveAuths: string[] = [];
    mockFetch.enqueue((_url, init) => {
      waveAuths.push(new Headers(init?.headers).get('authorization')!);
      return jsonResponse({ error: { message: 'A fail' } }, 503);
    });
    mockFetch.enqueue((_url, init) => {
      waveAuths.push(new Headers(init?.headers).get('authorization')!);
      return jsonResponse({ error: { message: 'B fail' } }, 503);
    });
    mockFetch.enqueue((_url, init) => {
      waveAuths.push(new Headers(init?.headers).get('authorization')!);
      return chatJson('C succeeds before A Wave 1');
    });
    const waveRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fair-free', messages: [{ role: 'user', content: 'wave' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(waveRes.status).toBe(200);
    expect(waveAuths.map((h) => h.replace(/^Bearer sk_([A-C])_\d+$/, '$1'))).toEqual(['A', 'B', 'C']);
  });
});
