import {
  assert,
  CleanupTracker,
  EXPECTED_STAGING_D1_NAME,
  EXPECTED_STAGING_D1_UUID,
  type KvCleanupAdapter,
  type KvExpirationPreflightOptions,
  newProbeId,
  PacedAdminClient,
  verifyLiveStagingPreflightGate,
  waitForBackgroundWritesSettled,
  type D1Executor,
} from './common.js';

export type DisposableProviderName = 'openrouter' | 'groq' | 'gemini' | 'cerebras';

export interface DisposableProviderConfig {
  apiKey: string;
  baseUrl?: string;
  modelId?: string;
}

export interface JobDProviderOptions {
  mockBaseUrl: string;
  disposableKeys?: Partial<Record<DisposableProviderName, DisposableProviderConfig>>;
  allowInsecureLocalMockForUnitTest?: boolean;
  kv?: KvCleanupAdapter;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  kvPreflight?: KvExpirationPreflightOptions;
}

export interface JobDResult {
  mockPassed: string[];
  waf403ObservedBehavior: string;
  disposableProviders: Record<string, 'PASS' | 'SKIPPED'>;
}

function validateMockOrigin(rawUrl: string, allowInsecureLocalForUnitTest = false): URL {
  const parsed = new URL(rawUrl);
  if (allowInsecureLocalForUnitTest) return parsed;
  assert(parsed.protocol === 'https:', `Mock provider base URL must use HTTPS, got "${parsed.protocol}"`);
  assert(
    parsed.port === '' || parsed.port === '443',
    `Mock provider base URL must use default HTTPS port 443, got "${parsed.port}"`,
  );
  return parsed;
}

export async function runJobDProviderTests(
  client: PacedAdminClient,
  d1: D1Executor,
  options: JobDProviderOptions,
): Promise<JobDResult> {
  const tracker = new CleanupTracker(client, d1, {
    jobName: 'd',
    kv: options.kv,
    now: options.now,
    kvPreflight: options.kvPreflight,
  });
  tracker.markStart();
  const mockPassed: string[] = [];
  const disposableProviders: Record<string, 'PASS' | 'SKIPPED'> = {
    openrouter: 'SKIPPED',
    groq: 'SKIPPED',
    gemini: 'SKIPPED',
    cerebras: 'SKIPPED',
  };
  let waf403ObservedBehavior = 'not_run';

  const mockOrigin = validateMockOrigin(options.mockBaseUrl, options.allowInsecureLocalMockForUnitTest);
  const mockRoot = options.mockBaseUrl.replace(/\/+$/, '');
  const mockHost = mockOrigin.hostname.toLowerCase();
  const todayUtc = new Date((options.now ?? Date.now)()).toISOString().slice(0, 10);

  try {
    await d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);
    await tracker.snapshotBaselineExternalState(['models:public:v1']);
    await tracker.snapshotTodayBudget(todayUtc);
    await verifyLiveStagingPreflightGate(client, d1);
    tracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    await tracker.flushJournal();

    // Paced sequential calls respect staging edge RATE_LIMITER (5 req / 10s)
    const settingsRes = await client.admin('GET', '/admin/v1/settings');
    assert(settingsRes.status === 200, `GET /settings failed: ${settingsRes.status}`);
    const routingRes = await client.admin('GET', '/admin/v1/routing');
    assert(routingRes.status === 200, `GET /routing failed: ${routingRes.status}`);

    const origSettings = (settingsRes.json?.data ?? {}) as Record<string, unknown>;
    const preEnabledWriteGuard =
      origSettings['security.d1_write_guard_enabled'] === true ||
      origSettings['security.d1_write_guard_enabled'] === 'true';
    tracker.trackSettingsSnapshot(origSettings);
    tracker.trackRoutingSnapshot(routingRes.json?.data as never);

    // Temporarily extend allowlist if previously constrained (or add mock + .invalid explicitly for explicit test isolation)
    const origAllowlist = Array.isArray(origSettings['security.provider_host_allowlist'])
      ? (origSettings['security.provider_host_allowlist'] as string[])
      : [];
    const tempAllowlist = Array.from(
      new Set([
        ...origAllowlist,
        mockHost,
        'nonexistent-p1b-probe.invalid',
        ...(options.disposableKeys?.openrouter ? ['openrouter.ai'] : []),
        ...(options.disposableKeys?.groq ? ['api.groq.com'] : []),
        ...(options.disposableKeys?.gemini ? ['generativelanguage.googleapis.com'] : []),
        ...(options.disposableKeys?.cerebras ? ['api.cerebras.ai'] : []),
      ]),
    );
    if (origAllowlist.length > 0) {
      tracker.markSettingsMutated();
      await tracker.flushJournal();
      const alRes = await client.admin('PATCH', '/admin/v1/settings', {
        updates: { 'security.provider_host_allowlist': tempAllowlist },
      });
      assert(alRes.status === 200, `Failed to extend allowlist: ${alRes.status}`);
    }

    const createProvWithCred = async (params: {
      name: string;
      baseUrl: string;
      adapterType?: 'openai_compatible' | 'gemini';
      authType?: 'bearer' | 'x_goog_api_key';
      secret: string;
      priority?: number;
      timeoutMs?: number;
    }) => {
      client.registerSecret(params.secret);
      const pRes = await client.admin('POST', '/admin/v1/providers', {
        name: params.name,
        base_url: params.baseUrl,
        adapter_type: params.adapterType ?? 'openai_compatible',
        auth_type: params.authType ?? 'bearer',
        priority: params.priority ?? 10,
        timeout_ms: params.timeoutMs ?? 15_000,
      });
      assert(pRes.status === 201, `Create provider ${params.name} failed: ${pRes.status}`);
      const provId = String((pRes.json?.data as Record<string, unknown>).id);
      tracker.providerIds.add(provId);
      await tracker.flushJournal();

      const cRes = await client.admin('POST', `/admin/v1/providers/${provId}/credentials`, {
        label: `${params.name}-cred`,
        secret: params.secret,
      });
      assert(cRes.status === 201, `Create credential for ${params.name} failed: ${cRes.status}`);
      const credId = String((cRes.json?.data as Record<string, unknown>).id);
      tracker.credentialIds.add(credId);
      assert(!JSON.stringify(cRes.json).includes(params.secret), 'Credential create leaked plaintext secret');
      await tracker.flushJournal();
      return { provId, credId };
    };

    // Mock classification scenarios (each uses an isolated provider + credential)
    const runCredOutcomeTest = async (params: {
      label: string;
      baseUrl: string;
      expectedOutcome: string;
      expectedHealth: string;
      expectedStatus?: number;
      expectedRetryAfter?: number;
      timeoutMs?: number;
    }) => {
      const { credId } = await createProvWithCred({
        name: newProbeId(`Mock-${params.label}`),
        baseUrl: params.baseUrl,
        secret: `sk-mock-${params.label}-00000000`,
        timeoutMs: params.timeoutMs ?? 10_000,
      });
      const tRes = await client.admin('POST', `/admin/v1/credentials/${credId}/test`);
      assert(tRes.status === 200, `Credential test ${params.label} HTTP error: ${tRes.status}`);
      const data = tRes.json?.data as Record<string, unknown>;
      assert(data.ok === false && data.supported === true, `${params.label} unexpected ok/supported`);
      assert(
        data.outcome === params.expectedOutcome,
        `${params.label}: expected outcome="${params.expectedOutcome}", got "${String(data.outcome)}"`,
      );
      if (params.expectedStatus !== undefined) {
        assert(data.provider_status === params.expectedStatus, `${params.label} status mismatch`);
      }
      if (params.expectedRetryAfter !== undefined) {
        assert(data.retry_after_seconds === params.expectedRetryAfter, `${params.label} retry_after mismatch`);
      }
      const cred = data.credential as Record<string, unknown>;
      assert(
        cred.health_status === params.expectedHealth,
        `${params.label}: expected health="${params.expectedHealth}", got "${String(cred.health_status)}"`,
      );
      mockPassed.push(params.label);
      return credId;
    };

    await runCredOutcomeTest({
      label: '401',
      baseUrl: `${mockRoot}/s/401`,
      expectedOutcome: 'auth_failed',
      expectedHealth: 'invalid',
      expectedStatus: 401,
    });

    // Provider-specific 403 case A: JSON permission denied
    await runCredOutcomeTest({
      label: '403-json',
      baseUrl: `${mockRoot}/s/403-json`,
      expectedOutcome: 'auth_failed',
      expectedHealth: 'invalid',
      expectedStatus: 403,
    });

    // Provider-specific 403 case B: WAF / CDN challenge HTML 403
    await runCredOutcomeTest({
      label: '403-waf',
      baseUrl: `${mockRoot}/s/403-waf`,
      expectedOutcome: 'auth_failed',
      expectedHealth: 'invalid',
      expectedStatus: 403,
    });
    waf403ObservedBehavior = 'verified_maps_403_waf_to_auth_failed_invalid_per_current_adapter_rule';

    await runCredOutcomeTest({
      label: '429',
      baseUrl: `${mockRoot}/s/429`,
      expectedOutcome: 'rate_limited',
      expectedHealth: 'cooldown',
      expectedStatus: 429,
      expectedRetryAfter: 45,
    });

    await runCredOutcomeTest({
      label: '503',
      baseUrl: `${mockRoot}/s/503`,
      expectedOutcome: 'upstream_unavailable',
      expectedHealth: 'degraded',
      expectedStatus: 503,
    });

    await runCredOutcomeTest({
      label: 'timeout',
      baseUrl: `${mockRoot}/s/timeout`,
      expectedOutcome: 'timeout',
      expectedHealth: 'degraded',
      timeoutMs: 1000,
    });

    await runCredOutcomeTest({
      label: 'network-error',
      baseUrl: 'https://nonexistent-p1b-probe.invalid/v1',
      expectedOutcome: 'network_error',
      expectedHealth: 'degraded',
    });

    // Circuit Breaker + Fallback + SSE end-to-end via mock
    tracker.markRoutingMutated();
    await tracker.flushJournal();
    const rPatch = await client.admin('PATCH', '/admin/v1/routing', {
      free_only: false,
      circuit_failure_threshold: 2,
      circuit_window_seconds: 300,
      circuit_cooldown_seconds: 300,
      max_total_attempts: 3,
      selection_strategy: 'priority',
    });
    assert(rPatch.status === 200, `PATCH /routing failed: ${rPatch.status}`);

    const p1 = await createProvWithCred({
      name: newProbeId('CbFail503'),
      baseUrl: `${mockRoot}/s/503`,
      secret: 'sk-mock-cb-p1-00000000',
      priority: 1,
    });
    const p2 = await createProvWithCred({
      name: newProbeId('CbHealthy'),
      baseUrl: `${mockRoot}/s/ok`,
      secret: 'sk-mock-cb-p2-00000000',
      priority: 2,
    });

    const gRes = await client.admin('POST', '/admin/v1/groups', {
      public_id: newProbeId('p1b-mock-cb'),
      display_name: 'Phase 1B Mock CB',
      required_capabilities: { text_chat: true, streaming: true },
    });
    assert(gRes.status === 201, `Create group failed: ${gRes.status}`);
    const grp = gRes.json?.data as { id: string; public_id: string };
    tracker.groupIds.add(grp.id);
    await tracker.flushJournal();

    for (const [provId, upModel] of [
      [p1.provId, 'mock-fail'],
      [p2.provId, 'mock-ok'],
    ] as const) {
      const mRes = await client.admin('POST', '/admin/v1/models', {
        provider_id: provId,
        group_id: grp.id,
        upstream_model_id: upModel,
        display_name: upModel,
        cost_class: 'free',
        capabilities: { text_chat: true, streaming: true, params: {} },
      });
      assert(mRes.status === 201, `Create model ${upModel} failed: ${mRes.status}`);
      tracker.modelIds.add(String((mRes.json?.data as Record<string, unknown>).id));
      await tracker.flushJournal();
    }

    const kRes = await client.admin('POST', '/admin/v1/keys', { label: newProbeId('mock-gw') });
    assert(kRes.status === 201, 'Create mock gateway key failed');
    const gwKey = kRes.json?.data as { id: string; key: string };
    tracker.keyIds.add(gwKey.id);
    client.registerSecret(gwKey.key);
    await tracker.flushJournal();

    // 2 gateway calls trigger P1 circuit opening (threshold=2) while succeeding via P2 fallback
    for (let i = 0; i < 2; i += 1) {
      const chatRes = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
        model: grp.public_id,
        messages: [{ role: 'user', content: `fallback-${i}` }],
        stream: false,
      });
      assert(chatRes.status === 200, `Fallback chat call ${i} failed: ${chatRes.status}`);
      const fbReqId = chatRes.headers.get('x-request-id') ?? '';
      if (fbReqId) {
        tracker.requestIds.add(fbReqId);
        await tracker.flushJournal();
      }
    }

    const p1After = await client.admin('GET', `/admin/v1/providers/${p1.provId}`);
    const p1Data = p1After.json?.data as Record<string, unknown>;
    assert(
      p1Data.health_status === 'cooldown' &&
        Number(p1Data.consecutive_failures) >= 2 &&
        p1Data.circuit_open_until !== null &&
        p1Data.last_failure_at !== null,
      'P1 circuit breaker did not open as expected',
    );
    mockPassed.push('circuit_breaker_and_fallback');

    // Reset P1 circuit cleanly & test SSE against healthy mock
    const p1Reset = await client.admin('POST', `/admin/v1/providers/${p1.provId}/reset-health`);
    assert(p1Reset.status === 200, 'Reset P1 circuit failed');
    await client.admin('PATCH', `/admin/v1/providers/${p1.provId}`, { enabled: false });

    const sseRes = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'stream test' }],
      stream: true,
    });
    assert(sseRes.status === 200, `Mock SSE failed: ${sseRes.status}`);
    assert(sseRes.text.includes('data: [DONE]'), 'Mock SSE response missing [DONE]');
    const sseReqId = sseRes.headers.get('x-request-id') ?? '';
    assert(sseReqId.length > 0, 'Missing x-request-id on Job D mock_sse_stream');
    tracker.requestIds.add(sseReqId);
    await tracker.flushJournal();
    await waitForBackgroundWritesSettled(d1, {
      requestId: sseReqId,
      expectUsageEvent: true,
      expectReservationReconciled: preEnabledWriteGuard,
      sleepFn: options.sleepFn,
    });
    mockPassed.push('mock_sse_stream');

    // Part 2: Optional Disposable Free-Tier Provider API Keys
    if (options.disposableKeys) {
      const defaults: Record<
        DisposableProviderName,
        { baseUrl: string; adapterType: 'openai_compatible' | 'gemini'; authType: 'bearer' | 'x_goog_api_key'; modelId: string }
      > = {
        openrouter: {
          baseUrl: 'https://openrouter.ai/api/v1',
          adapterType: 'openai_compatible',
          authType: 'bearer',
          modelId: 'meta-llama/llama-3.3-70b-instruct:free',
        },
        groq: {
          baseUrl: 'https://api.groq.com/openai/v1',
          adapterType: 'openai_compatible',
          authType: 'bearer',
          modelId: 'llama-3.1-8b-instant',
        },
        gemini: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          adapterType: 'gemini',
          authType: 'x_goog_api_key',
          modelId: 'gemini-2.0-flash',
        },
        cerebras: {
          baseUrl: 'https://api.cerebras.ai/v1',
          adapterType: 'openai_compatible',
          authType: 'bearer',
          modelId: 'llama3.1-8b',
        },
      };

      for (const name of ['openrouter', 'groq', 'gemini', 'cerebras'] as const) {
        const cfg = options.disposableKeys[name];
        if (!cfg || !cfg.apiKey) continue;
        const spec = defaults[name];
        const created = await createProvWithCred({
          name: newProbeId(`Disp-${name}`),
          baseUrl: cfg.baseUrl ?? spec.baseUrl,
          adapterType: spec.adapterType,
          authType: spec.authType,
          secret: cfg.apiKey,
          priority: 1,
        });
        const t = await client.admin('POST', `/admin/v1/credentials/${created.credId}/test`);
        assert(t.status === 200 && (t.json?.data as Record<string, unknown>).ok === true, `Disposable ${name} test failed`);

        const dispGrp = await client.admin('POST', '/admin/v1/groups', {
          public_id: newProbeId(`disp-${name}`),
          display_name: `Disposable ${name}`,
          required_capabilities: { text_chat: true, streaming: false },
        });
        assert(dispGrp.status === 201, `Disposable group ${name} failed`);
        const dGrpData = dispGrp.json?.data as { id: string; public_id: string };
        tracker.groupIds.add(dGrpData.id);
        await tracker.flushJournal();

        const dispModel = await client.admin('POST', '/admin/v1/models', {
          provider_id: created.provId,
          group_id: dGrpData.id,
          upstream_model_id: cfg.modelId ?? spec.modelId,
          display_name: `Disp ${name}`,
          cost_class: 'free',
          capabilities: { text_chat: true, streaming: true, params: {} },
        });
        assert(dispModel.status === 201, `Disposable model ${name} failed`);
        tracker.modelIds.add(String((dispModel.json?.data as Record<string, unknown>).id));
        await tracker.flushJournal();

        const dispChat = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
          model: dGrpData.public_id,
          messages: [{ role: 'user', content: 'Say OK' }],
          max_tokens: 10,
          stream: false,
        });
        assert(dispChat.status === 200, `Disposable ${name} chat failed: ${dispChat.status}`);
        const dispReqId = dispChat.headers.get('x-request-id') ?? '';
        if (dispReqId) {
          tracker.requestIds.add(dispReqId);
          await tracker.flushJournal();
        }
        disposableProviders[name] = 'PASS';
      }
    }

    return { mockPassed, waf403ObservedBehavior, disposableProviders };
  } finally {
    await tracker.cleanupAll();
  }
}
