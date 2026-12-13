import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { UsageRepository } from '../src/repositories/usage.repository';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { computeGatewayWorstCaseReservation } from '../src/utils/d1-write-accounting';
import { utcDateString } from '../src/utils/time';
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

function chatJson(reply: string, quotaHeaders: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({
      id: 'cmpl_stage4',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json', ...quotaHeaders },
    },
  );
}

describe('Account Architecture — Stage 4 Usage Attribution, Quotas, Metric A/B/C Budgets & Backup v1/v2', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  it('tracks Account usage across mid-day credential reassignment, exposes legacy_unattributed rows, and returns account_id + captured_account_id in /quotas without pooling', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const kRes = await adminReq(app, bundle, 'POST', '/admin/v1/keys', { label: 'client-1' });
    const gwKey = String((kRes.json.data as Record<string, unknown>).key);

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
    const acctA = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'Account A',
        priority: 10,
      })).json.data as Record<string, unknown>).id,
    );
    const acctB = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
        label: 'Account B',
        priority: 20,
      })).json.data as Record<string, unknown>).id,
    );
    const cred1 = String(
      ((await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${acctA}/credentials`, {
        label: 'k1',
        secret: 'sk_usage_1',
      })).json.data as Record<string, unknown>).id,
    );
    await adminReq(app, bundle, 'POST', '/admin/v1/models', {
      provider_id: pId,
      group_id: gId,
      upstream_model_id: 'llama-3.3',
      display_name: 'Llama 3.3',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });

    // Seed 1 historical legacy_unattributed row (account_id = NULL, account_bucket = '__legacy_unknown__')
    const today = utcDateString(Date.now());
    await bundle.db
      .prepare(
        `INSERT INTO usage_daily (date, provider_id, account_id, account_bucket, credential_id, attempts_count, success_count, failure_count, updated_at)
         VALUES (?, ?, NULL, '__legacy_unknown__', 'cred_old', 4, 4, 0, ?)`,
      )
      .bind(today, pId, Date.now() - 1000)
      .run();

    // Execute 1 request under acctA with quota headers
    mockFetch.enqueue(() =>
      chatJson('under-a', {
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '999',
        'x-ratelimit-limit-tokens': '100000',
        'x-ratelimit-remaining-tokens': '99000',
      }),
    );
    const rA = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi a' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(rA.status).toBe(200);

    // Move cred1 mid-day from acctA -> acctB, then execute 2 requests under acctB
    expect(
      (await adminReq(app, bundle, 'PATCH', `/admin/v1/credentials/${cred1}`, { account_id: acctB }))
        .status,
    ).toBe(200);

    for (let i = 0; i < 2; i++) {
      mockFetch.enqueue(() => chatJson(`under-b-${i}`));
      const rB = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi b' }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(rB.status).toBe(200);
    }

    // Verify usage summary group_by=account keeps A(1), B(2), and NULL legacy_unattributed(4) distinct!
    const sumRes = await adminReq(app, bundle, 'GET', '/admin/v1/usage/summary?group_by=account');
    expect(sumRes.status).toBe(200);
    const items = (sumRes.json.data as { items: Array<Record<string, unknown>> }).items;
    expect(items.find((r) => r.account_id === null)).toMatchObject({
      attribution_status: 'legacy_unattributed',
      attempts_count: 4,
    });
    expect(items.find((r) => r.account_id === acctA)).toMatchObject({
      attribution_status: 'attributed',
      attempts_count: 1,
    });
    expect(items.find((r) => r.account_id === acctB)).toMatchObject({
      attribution_status: 'attributed',
      attempts_count: 2,
    });

    // Verify getTodayObservedUsageByCredential sums across buckets (1 + 2 = 3), while ByAccount keeps 1 vs 2
    const usageRepo = new UsageRepository(bundle.db);
    const byCred = await usageRepo.getTodayObservedUsageByCredential(today);
    const byAcct = await usageRepo.getTodayObservedUsageByAccount(today);
    expect(byCred.get(cred1)).toBe(3);
    expect(byAcct.get(acctA)).toBe(1);
    expect(byAcct.get(acctB)).toBe(2);

    // Verify /quotas lists cred1 under current account acctB, while snapshots retain captured_account_id = acctA!
    const quotasRes = await adminReq(app, bundle, 'GET', '/admin/v1/quotas');
    expect(quotasRes.status).toBe(200);
    const credQuota = (quotasRes.json.data as Array<Record<string, unknown>>).find(
      (q) => q.credential_id === cred1,
    );
    expect(credQuota).toBeDefined();
    expect(credQuota!.account_id).toBe(acctB);
    const snaps = credQuota!.snapshots as Array<Record<string, unknown>>;
    expect(snaps.length).toBe(2);
    expect(snaps.every((s) => s.captured_account_id === acctA)).toBe(true);
  });

  it('keeps D1 Metric A (<= 25 API calls), Metric B (<= 49/51 changes) & single-query settings across N=0, N=1 & N=5 worst-case half-open outages with guard off and on', async () => {
    const setup5Accounts = async (guardEnabled: boolean) => {
      const bundle = await createTestEnv();
      const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
      const kRes = await adminReq(app, bundle, 'POST', '/admin/v1/keys', { label: 'budget-bench' });
      const gwKey = String((kRes.json.data as Record<string, unknown>).key);

      await adminReq(app, bundle, 'PATCH', '/admin/v1/settings', {
        updates: {
          'gateway.daily_rate_limit_per_key': 500,
          'security.d1_write_guard_enabled': guardEnabled,
        },
      });
      const gId = String(
        ((await adminReq(app, bundle, 'POST', '/admin/v1/groups', {
          public_id: 'bench-free',
          display_name: 'Bench Free',
        })).json.data as Record<string, unknown>).id,
      );

      const acctIds: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const pId = String(
          ((await adminReq(app, bundle, 'POST', '/admin/v1/providers', {
            name: `BenchProv${i}`,
            base_url: `https://api${i}.groq.com/openai/v1`,
            adapter_type: 'openai_compatible',
            auth_type: 'bearer',
            priority: i * 10,
          })).json.data as Record<string, unknown>).id,
        );
        const aId = String(
          ((await adminReq(app, bundle, 'POST', `/admin/v1/providers/${pId}/accounts`, {
            label: `Acct ${i}`,
            priority: 10,
          })).json.data as Record<string, unknown>).id,
        );
        acctIds.push(aId);
        await adminReq(app, bundle, 'POST', `/admin/v1/accounts/${aId}/credentials`, {
          label: `k${i}`,
          secret: `sk_bench_${i}`,
        });
        await adminReq(app, bundle, 'POST', '/admin/v1/models', {
          provider_id: pId,
          group_id: gId,
          upstream_model_id: `m-${i}`,
          display_name: `Model ${i}`,
          cost_class: 'free',
          capabilities: { text_chat: true, streaming: true, params: {} },
        });
      }

      await adminReq(app, bundle, 'PATCH', '/admin/v1/routing', {
        selection_strategy: 'round_robin',
        max_total_attempts: 5,
        max_per_provider_attempts: 5,
        circuit_failure_threshold: 2,
        circuit_cooldown_seconds: 60,
      });

      // Seed existing daily budget row & all 5 accounts in expired cooldown -> worst-case 4 half-open fail outages + 1 half-open win!
      if (guardEnabled) {
        const nowTs = Date.now();
        await bundle.db
          .prepare(
            `INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
             VALUES (?, 0, 0, 0, 0, ?)
             ON CONFLICT(utc_date) DO NOTHING`,
          )
          .bind(utcDateString(nowTs), nowTs)
          .run();
      }
      const past = Date.now() - 10_000;
      await bundle.db.prepare("UPDATE accounts SET health_status = 'cooldown', circuit_open_until = ?, consecutive_failures = 2").bind(past).run();
      await bundle.db.prepare("UPDATE providers SET health_status = 'cooldown', circuit_open_until = ?, consecutive_failures = 2").bind(past).run();

      return { bundle, app, gwKey };
    };

    for (const guardEnabled of [false, true]) {
      const { bundle, app, gwKey } = await setup5Accounts(guardEnabled);

      // Enqueue 4 x 503 outages + 1 x 200 win with 2 quota headers
      for (let i = 0; i < 4; i++) {
        mockFetch.enqueue(() => jsonResponse({ error: { message: `down-${i}` } }, 503));
      }
      mockFetch.enqueue(() =>
        chatJson('recovered-5th', {
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '99',
          'x-ratelimit-limit-tokens': '1000',
          'x-ratelimit-remaining-tokens': '990',
        }),
      );

      bundle.db.resetStats();
      const res5 = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'bench-free', messages: [{ role: 'user', content: 'worst-case' }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(res5.status).toBe(200);

      // 1. Metric A: MUST stay strictly <= 25 D1 API calls (< 50% of Cloudflare Workers Free 50 limit!)
      expect(bundle.db.stats.apiCalls).toBeLessThanOrEqual(25);
      // Verify settings loaded ONCE via single SELECT * FROM settings per request
      const settingsSelects = bundle.db.stats.history.filter((h) => h.sql.includes('FROM settings'));
      expect(settingsSelects.length).toBe(1);
      // 2. Metric B: logical totalChanges <= 49 (guard=off) / <= 51 (guard=on)
      expect(bundle.db.stats.totalChanges).toBeLessThanOrEqual(guardEnabled ? 51 : 49);

      // 3. When guard=on, verified physical writes MUST stay strictly within W_max(N=5, M=2) = 168
      if (guardEnabled) {
        const daily = await bundle.db
          .prepare('SELECT reserved_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
          .bind(utcDateString(Date.now()))
          .first<{ reserved_writes: number; estimated_writes: number }>();
        expect(daily?.reserved_writes).toBe(0);
        const wMax5 = computeGatewayWorstCaseReservation({
          maxAttempts: 5,
          stage: 0,
          isStreaming: false,
          streamMaxDurationMs: 600_000,
          heartbeatIntervalMs: 60_000,
          quotaMetricsMax: 2,
          accountsSchemaActive: true,
        });
        expect(wMax5).toBe(168);
        expect(daily!.estimated_writes).toBeLessThanOrEqual(wMax5);
      }

      // Check N=0 and N=1 warm footprints too
      mockFetch.enqueue(() => chatJson('warm-1'));
      bundle.db.resetStats();
      const res1 = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'bench-free', messages: [{ role: 'user', content: 'warm 1' }] }),
        },
        bundle.env,
        bundle.ctx,
      );
      expect(res1.status).toBe(200);
      expect(bundle.db.stats.apiCalls).toBeLessThanOrEqual(guardEnabled ? 12 : 9);
    }
  });

  it('supports Backup v2 export/import, clean-DB restore warnings, conflict/eligibility validation, insert-before-prune, KV bust, and v1 preservation', async () => {
    const srcBundle = await createTestEnv();
    const srcApp = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const p1 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', '/admin/v1/providers', {
        name: 'Groq',
        base_url: 'https://api.groq.com/openai/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
      })).json.data as Record<string, unknown>).id,
    );
    const p2 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', '/admin/v1/providers', {
        name: 'OpenRouter',
        base_url: 'https://openrouter.ai/api/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
      })).json.data as Record<string, unknown>).id,
    );
    const g1 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', '/admin/v1/groups', {
        public_id: 'chat-free',
        display_name: 'Chat Free',
      })).json.data as Record<string, unknown>).id,
    );
    const a1 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', `/admin/v1/providers/${p1}/accounts`, {
        label: 'Primary',
        owner_note: 'Primary free acct',
      })).json.data as Record<string, unknown>).id,
    );
    const a2 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', `/admin/v1/providers/${p1}/accounts`, {
        label: 'Secondary',
      })).json.data as Record<string, unknown>).id,
    );
    await adminReq(srcApp, srcBundle, 'POST', `/admin/v1/accounts/${a1}/credentials`, {
      label: 'k1',
      secret: 'sk_never_exported_secret_999',
    });
    const m1 = String(
      ((await adminReq(srcApp, srcBundle, 'POST', '/admin/v1/models', {
        provider_id: p1,
        group_id: g1,
        upstream_model_id: 'llama-3.3',
        display_name: 'Llama 3.3',
        cost_class: 'free',
        eligibility_mode: 'selected_accounts',
        eligible_account_ids: [a1],
      })).json.data as Record<string, unknown>).id,
    );

    const expRes = await adminReq(srcApp, srcBundle, 'GET', '/admin/v1/backup/export');
    expect(expRes.status).toBe(200);
    const expData = expRes.json.data as Record<string, unknown>;
    expect(expData.schema_version).toBe(2);
    expect(expData.credential_restore_supported).toBe(false);
    expect(Array.isArray(expData.accounts)).toBe(true);
    expect((expData.accounts as unknown[]).length).toBe(2);
    expect((expData.model_account_eligibility as unknown[]).length).toBe(1);
    expect(JSON.stringify(expData)).not.toContain('sk_never_exported_secret_999');

    // Clean DB restore of v2 backup succeeds + reports credential_restore_supported: false + hides models until creds re-added
    const dstBundle = await createTestEnv();
    const dstApp = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const impDry = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=true', expData);
    expect(impDry.status).toBe(200);
    expect(impDry.json.data).toMatchObject({
      dry_run: true,
      schema_version: 2,
      credential_restore_supported: false,
      accounts_count: 2,
      model_account_eligibility_count: 1,
    });

    const impLive = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=false', expData);
    expect(impLive.status).toBe(200);
    const dstKey = String(
      ((await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/keys', { label: 'restored-cli' })).json.data as Record<string, unknown>).key,
    );
    // Restored models without credentials are excluded from /v1/models
    const pubBeforeCred = await dstApp.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${dstKey}` } },
      dstBundle.env,
      dstBundle.ctx,
    );
    expect(((await pubBeforeCred.json()) as { data: Array<{ id: string }> }).data.map((d) => d.id)).not.toContain('chat-free');

    // Swap model eligibility a1 -> a2 via v2 re-import (insert-before-prune) safely
    const swappedPayload = {
      ...expData,
      model_account_eligibility: [{ model_id: m1, account_id: a2 }],
    };
    const impSwap = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=false', swappedPayload);
    expect(impSwap.status).toBe(200);
    const dstModels = ((await adminReq(dstApp, dstBundle, 'GET', '/admin/v1/models')).json.data as Array<Record<string, unknown>>);
    expect(dstModels.find((m) => m.id === m1)).toMatchObject({
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [a2],
    });

    // Conflict checks: account_provider_mismatch (409) & account_label_conflict (409) & cross-provider mae (422)
    const badProvMismatch = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=true', {
      schema_version: 2,
      providers: [{ id: p2, name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', adapter_type: 'openai_compatible', auth_type: 'bearer', enabled: 1, priority: 20, timeout_ms: 5000, fallback_enabled: 1 }],
      accounts: [{ id: a1, provider_id: p2, label: 'Moved ID', enabled: 1 }],
    });
    expect(badProvMismatch.status).toBe(409);

    const badLabelConflict = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=true', {
      schema_version: 2,
      accounts: [{ id: 'acct_brand_new', provider_id: p1, label: 'primary', enabled: 1 }],
    });
    expect(badLabelConflict.status).toBe(409);

    const badCrossMae = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=true', {
      schema_version: 2,
      accounts: [{ id: 'acct_or_1', provider_id: p2, label: 'OR1', enabled: 1 }],
      models: [{ id: m1, provider_id: p1, group_id: g1, upstream_model_id: 'llama-3.3', display_name: 'Llama 3.3', cost_class: 'free', enabled: 1, eligibility_mode: 'selected_accounts', capabilities_json: '{"text_chat":true,"streaming":false,"params":{}}' }],
      model_account_eligibility: [{ model_id: m1, account_id: 'acct_or_1' }],
    });
    expect(badCrossMae.status).toBe(422);

    // v1 legacy import into populated dstBundle MUST preserve existing accounts & selected_accounts eligibility!
    const v1Import = await adminReq(dstApp, dstBundle, 'POST', '/admin/v1/backup/import?dry_run=false', {
      schema_version: 1,
      providers: expData.providers,
      fallback_groups: expData.fallback_groups,
      models: (expData.models as Array<Record<string, unknown>>).map(({ eligibility_mode: _em, ...rest }) => rest),
    });
    expect(v1Import.status).toBe(200);
    const modelsAfterV1 = ((await adminReq(dstApp, dstBundle, 'GET', '/admin/v1/models')).json.data as Array<Record<string, unknown>>);
    expect(modelsAfterV1.find((m) => m.id === m1)).toMatchObject({
      eligibility_mode: 'selected_accounts',
      eligible_account_ids: [a2],
    });
  });
});
