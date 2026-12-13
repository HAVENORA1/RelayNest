import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { EncryptionService } from '../src/services/encryption.service';
import { generatePrefixedKey, sha256Hex } from '../src/utils/crypto';
import { MockFetchController, jsonResponse, sseResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ENCRYPTION_KEY_V1 } from './helpers/test-env';

describe('Capability-Aware Routing, Fallback, Cooldown, Circuit Breaker & Timeouts', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function seedTopology() {
    const bundle = await createTestEnv();
    const enc = new EncryptionService(bundle.env);
    const now = Date.now();

    const gwKey = generatePrefixedKey('rn_');
    await bundle.db
      .prepare(
        `INSERT INTO gateway_clients (id, label, key_hash, key_prefix, key_last4, enabled, rate_limit_per_min, created_at)
         VALUES ('client_1', 'app', ?, ?, ?, 1, 60, ?)`,
      )
      .bind(await sha256Hex(gwKey), gwKey.slice(0, 7), gwKey.slice(-4), now)
      .run();

    // Providers: p1 (Groq, priority 10), p2 (OpenRouter, priority 20), p3 (Custom limited/non-stream, priority 30)
    await bundle.db.batch([
      bundle.db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, timeout_ms, fallback_enabled, created_at, updated_at)
           VALUES ('p1', 'Groq', 'https://api.groq.com/openai/v1', 'openai_compatible', 'bearer', 10, 5000, 1, ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, timeout_ms, fallback_enabled, created_at, updated_at)
           VALUES ('p2', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai_compatible', 'bearer', 20, 5000, 1, ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, auth_header_name, priority, timeout_ms, fallback_enabled, created_at, updated_at)
           VALUES ('p3', 'CustomNoStream', 'https://custom.example.com', 'generic_http', 'custom_header', 'x-api-key', 30, 5000, 1, ?, ?)`,
        )
        .bind(now, now),
    ]);

    const c1 = await enc.encryptCredential('gsk_secret_p1', 'p1', 'cred_1');
    const c2 = await enc.encryptCredential('sk_or_secret_p2', 'p2', 'cred_2');
    const c3 = await enc.encryptCredential('gen_secret_p3', 'p3', 'cred_3');
    await bundle.db.batch([
      bundle.db
        .prepare(
          `INSERT INTO accounts (id, provider_id, label, priority, enabled, health_status, created_at, updated_at)
           VALUES ('acct_1', 'p1', 'Acct 1', 100, 1, 'healthy', ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO accounts (id, provider_id, label, priority, enabled, health_status, created_at, updated_at)
           VALUES ('acct_2', 'p2', 'Acct 2', 100, 1, 'healthy', ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO accounts (id, provider_id, label, priority, enabled, health_status, created_at, updated_at)
           VALUES ('acct_3', 'p3', 'Acct 3', 100, 1, 'healthy', ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO credentials (id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, created_at, updated_at)
           VALUES ('cred_1', 'p1', 'acct_1', 'k1', ?, 1, ?, 1, 'healthy', ?, ?)`,
        )
        .bind(c1.ciphertext, c1.fingerprint, now, now),
      bundle.db
        .prepare(
          `INSERT INTO credentials (id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, created_at, updated_at)
           VALUES ('cred_2', 'p2', 'acct_2', 'k2', ?, 1, ?, 1, 'healthy', ?, ?)`,
        )
        .bind(c2.ciphertext, c2.fingerprint, now, now),
      bundle.db
        .prepare(
          `INSERT INTO credentials (id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, created_at, updated_at)
           VALUES ('cred_3', 'p3', 'acct_3', 'k3', ?, 1, ?, 1, 'healthy', ?, ?)`,
        )
        .bind(c3.ciphertext, c3.fingerprint, now, now),
    ]);

    await bundle.db.batch([
      bundle.db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
           VALUES ('g_fast', 'fast-free', 'Fast Free', '{"text_chat":true}', 1, ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
           VALUES ('g_empty', 'empty-group', 'Empty', '{"text_chat":true}', 1, ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
           VALUES ('g_paid_only', 'paid-group', 'Paid', '{"text_chat":true}', 1, ?, ?)`,
        )
        .bind(now, now),
      bundle.db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
           VALUES ('g_nostream', 'no-stream', 'No Stream', '{"text_chat":true}', 1, ?, ?)`,
        )
        .bind(now, now),
    ]);

    await bundle.db.batch([
      // m1 on Groq: supports temperature, max_tokens=2048, streaming
      bundle.db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, max_output_tokens, created_at, updated_at)
           VALUES ('m1', 'p1', 'g_fast', 'llama-3.3-70b-versatile', 'Groq Llama', 'free', 1,
                   '{"text_chat":true,"streaming":true,"params":{"temperature":true,"max_tokens":true}}', 2048, ?, ?)`,
        )
        .bind(now, now),
      // m2 on OpenRouter: ALSO supports seed!
      bundle.db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, max_output_tokens, created_at, updated_at)
           VALUES ('m2', 'p2', 'g_fast', 'meta-llama/llama-3.3-70b-instruct:free', 'OR Llama', 'free', 1,
                   '{"text_chat":true,"streaming":true,"params":{"temperature":true,"max_tokens":true,"seed":true}}', 4096, ?, ?)`,
        )
        .bind(now, now),
      // m_paid: compatible with seed+stream but cost_class='paid'
      bundle.db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, max_output_tokens, created_at, updated_at)
           VALUES ('m_paid', 'p2', 'g_paid_only', 'openai/gpt-4o', 'Paid GPT', 'paid', 1,
                   '{"text_chat":true,"streaming":true,"params":{"temperature":true,"max_tokens":true}}', 4096, ?, ?)`,
        )
        .bind(now, now),
      // m_nostream on p3
      bundle.db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, max_output_tokens, metadata_json, created_at, updated_at)
           VALUES ('m_ns', 'p3', 'g_nostream', 'custom-text', 'Custom', 'free', 1,
                   '{"text_chat":true,"streaming":false,"params":{}}', 512,
                   '{"generic_http":{"request":{"path":"/infer","body":{"prompt":"{{last_user_message}}"}},"response":{"text_path":"text"}}}', ?, ?)`,
        )
        .bind(now, now),
    ]);

    return { bundle, gwKey, enc };
  }

  it('enforces exact error precedence, parameter validation (max_tokens conflict, stream_options), and skips incompatible candidates cleanly', async () => {
    const { bundle, gwKey } = await seedTopology();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const callGw = (body: Record<string, unknown>) =>
      app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        bundle.env,
        bundle.ctx,
      );

    // Unknown/disabled model -> 404 model_not_found
    const r404 = await callGw({ model: 'does-not-exist', messages: [{ role: 'user', content: 'hi' }] });
    expect(r404.status).toBe(404);
    expect(((await r404.json()) as { error: { code: string } }).error.code).toBe('model_not_found');

    // Enabled empty group -> 503 no_provider_available
    const rEmpty = await callGw({ model: 'empty-group', messages: [{ role: 'user', content: 'hi' }] });
    expect(rEmpty.status).toBe(503);

    // Conflicting max_tokens != max_completion_tokens -> 400 invalid_request
    const rConflict = await callGw({
      model: 'fast-free',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 100,
      max_completion_tokens: 200,
    });
    expect(rConflict.status).toBe(400);

    // stream_options without stream: true -> 400 invalid_request
    const rStreamOpt = await callGw({
      model: 'fast-free',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      stream_options: { include_usage: true },
    });
    expect(rStreamOpt.status).toBe(400);

    // streaming_not_supported on non-streaming group -> 400 streaming_not_supported
    const rNoStream = await callGw({
      model: 'no-stream',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    expect(rNoStream.status).toBe(400);
    expect(((await rNoStream.json()) as { error: { code: string } }).error.code).toBe('streaming_not_supported');

    // Capability rejection BEFORE free_only on paid-group (e.g. seed=42 unsupported) -> 400 no_compatible_candidate
    const rCapFirst = await callGw({
      model: 'paid-group',
      messages: [{ role: 'user', content: 'hi' }],
      seed: 42,
    });
    expect(rCapFirst.status).toBe(400);
    expect(((await rCapFirst.json()) as { error: { code: string } }).error.code).toBe('no_compatible_candidate');

    // Supported features on paid-group when free_only=1 -> 503 free_only
    const rFreeOnly = await callGw({
      model: 'paid-group',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(rFreeOnly.status).toBe(503);
    expect(((await rFreeOnly.json()) as { error: { reason: string } }).error.reason).toBe('free_only');

    // Requests with seed=42 on fast-free skip m1 (no seed) and execute directly on m2 (OpenRouter)!
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Seeded response' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
    );
    const rSeeded = await callGw({
      model: 'fast-free',
      messages: [{ role: 'user', content: 'hi' }],
      seed: 42,
      max_tokens: 3000, // also > m1's 2048, fits m2's 4096
    });
    expect(rSeeded.status).toBe(200);
    expect(rSeeded.headers.get('x-relaynest-provider')).toBe('OpenRouter');
    expect(mockFetch.calls.length).toBe(1);

    // Disable auto routing -> 400 auto_routing_disabled
    await bundle.db.prepare('UPDATE routing_policies SET auto_routing_enabled = 0').run();
    const rAutoOff = await callGw({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
    expect(rAutoOff.status).toBe(400);
    expect(((await rAutoOff.json()) as { error: { code: string } }).error.code).toBe('auto_routing_disabled');
  });

  it('performs 429 fallback, cooldown tracking, 401 credential_invalid alerting, circuit breaker, and non-retryable 400 stop', async () => {
    const { bundle, gwKey } = await seedTopology();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const callGw = (body: Record<string, unknown>) =>
      app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        bundle.env,
        bundle.ctx,
      );

    // Attempt 1 (p1 Groq) returns 429 Retry-After: 45; Attempt 2 (p2 OpenRouter) returns 200
    mockFetch.enqueue(() =>
      jsonResponse({ error: { message: 'slow down', code: 'rate_limit' } }, 429, { 'retry-after': '45' }),
    );
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Fallback succeeded' }, finish_reason: 'stop' }],
      }),
    );

    const res = await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-relaynest-provider')).toBe('OpenRouter');
    const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0]?.message.content).toBe('Fallback succeeded');

    // Verify p1/cred_1 entered cooldown
    const cred1 = await bundle.db
      .prepare("SELECT health_status, cooldown_until FROM credentials WHERE id = 'cred_1'")
      .first<{ health_status: string; cooldown_until: number | null }>();
    expect(cred1?.health_status).toBe('cooldown');
    expect(cred1?.cooldown_until).toBeGreaterThan(Date.now());

    // Next call while cred_1 is in cooldown skips Groq completely and goes straight to OpenRouter (2nd fetch call -> total 3)
    // Clear cred_1 cooldown & test non-retryable upstream 400 stops immediately without trying OpenRouter!
    await bundle.db
      .prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL WHERE id = 'cred_1'")
      .run();
    const beforeNonRetry = mockFetch.calls.length;
    mockFetch.enqueue(() =>
      jsonResponse({ error: { message: 'bad context length', code: 'context_length_exceeded' } }, 400),
    );
    const nonRetryRes = await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'x' }] });
    expect(nonRetryRes.status).toBe(502);
    expect(mockFetch.calls.length - beforeNonRetry).toBe(1);

    // Test 401 credential_invalid marks credential invalid AND generates alert
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'revoked key' } }, 401));
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered via OR' }, finish_reason: 'stop' }],
      }),
    );
    const authFailRes = await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'y' }] });
    expect(authFailRes.status).toBe(200);

    const cred1After401 = await bundle.db
      .prepare("SELECT health_status FROM credentials WHERE id = 'cred_1'")
      .first<{ health_status: string }>();
    expect(cred1After401?.health_status).toBe('invalid');
    const alert = await bundle.db
      .prepare("SELECT type, severity FROM alert_events WHERE resource_id = 'cred_1' AND type = 'credential_invalid'")
      .first<{ type: string; severity: string }>();
    expect(alert).toMatchObject({ type: 'credential_invalid', severity: 'critical' });

    // Circuit breaker: lower threshold to 2, send 2 failures on p2 -> opens p2 circuit -> 503 with Retry-After!
    await bundle.db.prepare('UPDATE routing_policies SET circuit_failure_threshold = 2').run();
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'down' } }, 503));
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'down' } }, 503));
    await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'z1' }] });
    await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'z2' }] });

    const p2Circuit = await bundle.db
      .prepare("SELECT health_status, circuit_open_until FROM providers WHERE id = 'p2'")
      .first<{ health_status: string; circuit_open_until: number | null }>();
    expect(p2Circuit?.health_status).toBe('cooldown');
    expect(p2Circuit?.circuit_open_until).toBeGreaterThan(Date.now());

    const noProvRes = await callGw({ model: 'fast-free', messages: [{ role: 'user', content: 'z3' }] });
    expect(noProvRes.status).toBe(503);
    expect(noProvRes.headers.get('retry-after')).toBeTruthy();
  });

  it('handles streaming pre-first-byte fallback AND mid-stream SSE error event without switching providers', async () => {
    const { bundle, gwKey } = await seedTopology();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // Pre-first-byte 500 on p1 falls back to streaming SSE on p2
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'pre-stream crash' } }, 500));
    mockFetch.enqueue(() =>
      sseResponse([
        'data: {"id":"up","choices":[{"index":0,"delta":{"role":"assistant","content":"Streamed "}}]}\n\n',
        'data: {"id":"up","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );

    const streamRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'stream' }], stream: true }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
    expect(streamRes.headers.get('x-relaynest-provider')).toBe('OpenRouter');
    const sseBody = await streamRes.text();
    expect(sseBody).toContain('Streamed ');
    expect(sseBody).toContain('data: [DONE]');

    // Reset health so p1 goes first; emit 1 chunk then malformed chunk mid-stream -> must emit SSE error event & NOT call p2!
    await bundle.db
      .prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL")
      .run();
    await bundle.db
      .prepare("UPDATE providers SET health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0")
      .run();
    const callsBeforeMidErr = mockFetch.calls.length;
    mockFetch.enqueue(() =>
      sseResponse([
        'data: {"id":"up","choices":[{"index":0,"delta":{"role":"assistant","content":"Partial "}}]}\n\n',
        'data: {corrupt-json-midstream\n\n',
      ]),
    );

    const midErrRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'stream2' }], stream: true }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(midErrRes.status).toBe(200);
    const midErrText = await midErrRes.text();
    expect(midErrText).toContain('Partial ');
    expect(midErrText).toContain('"code":"provider_error"');
    expect(mockFetch.calls.length - callsBeforeMidErr).toBe(1);
  });

  it('respects timeout precedence (abort slow upstream provider and fallback when budget remains)', async () => {
    const { bundle, gwKey } = await seedTopology();
    // p1 timeout_ms = 50ms? Wait CHECK constraint is >= 1000ms! Let's use 1000ms for p1 & overall 5000ms
    await bundle.db.prepare("UPDATE providers SET timeout_ms = 1000 WHERE id = 'p1'").run();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    mockFetch.enqueue((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
    });
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered after timeout' }, finish_reason: 'stop' }],
      }),
    );

    const res = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'timeout test' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-relaynest-provider')).toBe('OpenRouter');
  });

  it('supports round_robin, least_recently_used, least_observed_usage, auto dedupe, and fallback_enabled=false', async () => {
    const { bundle, gwKey } = await seedTopology();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // Add duplicate member on same provider+model into second group to verify "auto" deduplication
    const now = Date.now();
    await bundle.db
      .prepare(
        `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
         VALUES ('g_second', 'dup-group', 'Dup Group', '{"text_chat":true}', 1, ?, ?)`,
      )
      .bind(now, now)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, max_output_tokens, created_at, updated_at)
         VALUES ('m_dup', 'p1', 'g_second', 'llama-3.3-70b-versatile', 'Groq Dup', 'free', 1,
                 '{"text_chat":true,"streaming":true,"params":{"temperature":true,"max_tokens":true}}', 2048, ?, ?)`,
      )
      .bind(now, now)
      .run();

    // Disable p3 so only p1 (in 2 groups) and p2 (fallback_enabled=0) remain eligible
    await bundle.db.prepare("UPDATE providers SET enabled = 0 WHERE id = 'p3'").run();
    await bundle.db.prepare("UPDATE providers SET fallback_enabled = 0 WHERE id = 'p2'").run();
    await bundle.db.prepare("UPDATE routing_policies SET max_per_provider_attempts = 2").run();
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'p1 fail' } }, 503));
    const singleProvFail = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'dedupe' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    // p1 was deduped (only 1 call despite being in 2 groups!) and p2 was skipped as fallback because fallback_enabled=0!
    expect(singleProvFail.status).toBe(502);
    expect(mockFetch.calls.length).toBe(1);

    // Re-enable p1/p2 health & round_robin rotation alternates p1 and p2 across requests
    await bundle.db.prepare("UPDATE providers SET fallback_enabled = 1, health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0").run();
    await bundle.db.prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL, consecutive_failures = 0").run();
    await bundle.db.prepare("UPDATE routing_policies SET selection_strategy = 'round_robin'").run();
    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'rr ok' }, finish_reason: 'stop' }],
      }),
    );

    const rr1 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'rr1' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    const rr2 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'rr2' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(rr1.headers.get('x-relaynest-provider')).not.toBe(rr2.headers.get('x-relaynest-provider'));

    // least_observed_usage picks cred with fewest usage_daily attempts today
    await bundle.db.prepare("UPDATE routing_policies SET selection_strategy = 'least_observed_usage'").run();
    const today = new Date().toISOString().slice(0, 10);
    await bundle.db
      .prepare(
        `INSERT INTO usage_daily (date, provider_id, account_id, account_bucket, credential_id, attempts_count, success_count, failure_count, updated_at)
         VALUES (?, 'p1', 'acct_1', 'acct_1', 'cred_1', 999, 999, 0, ?)
         ON CONFLICT(date, provider_id, account_bucket, credential_id) DO UPDATE SET attempts_count = 999`,
      )
      .bind(today, now)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO usage_daily (date, provider_id, account_id, account_bucket, credential_id, attempts_count, success_count, failure_count, updated_at)
         VALUES (?, 'p2', 'acct_2', 'acct_2', 'cred_2', 1, 1, 0, ?)
         ON CONFLICT(date, provider_id, account_bucket, credential_id) DO UPDATE SET attempts_count = 1`,
      )
      .bind(today, now)
      .run();

    const louRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'lou' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(louRes.status).toBe(200);
    expect(louRes.headers.get('x-relaynest-provider')).toBe('OpenRouter');

    // least_recently_used picks cred with oldest last_used_at
    await bundle.db.prepare("UPDATE routing_policies SET selection_strategy = 'least_recently_used'").run();
    await bundle.db.prepare("UPDATE credentials SET last_used_at = 2000 WHERE id = 'cred_2'").run();
    await bundle.db.prepare("UPDATE credentials SET last_used_at = 1000 WHERE id = 'cred_1'").run();
    const lruRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'lru' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(lruRes.status).toBe(200);
    expect(lruRes.headers.get('x-relaynest-provider')).toBe('Groq');
  });

  it('enforces circuit_window_seconds expiry, atomic concurrent failure counts, half-open probe double cooldown, and Gemini/GenericHTTP E2E', async () => {
    const { bundle, gwKey, enc } = await seedTopology();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const now = Date.now();

    // 1. Old provider failure outside circuit_window_seconds (300s) expires and resets counter to 1 instead of opening circuit
    await bundle.db.prepare("UPDATE routing_policies SET circuit_failure_threshold = 2, circuit_window_seconds = 300, circuit_cooldown_seconds = 60").run();
    await bundle.db
      .prepare("UPDATE providers SET consecutive_failures = 1, last_failure_at = ?, health_status = 'degraded' WHERE id = 'p1'")
      .bind(now - 400_000)
      .run();
    await bundle.db.prepare("UPDATE providers SET enabled = 0 WHERE id IN ('p2', 'p3')").run();

    mockFetch.enqueue(() => jsonResponse({ error: { message: 'transient' } }, 503));
    await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'window' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    const p1AfterExpired = await bundle.db
      .prepare("SELECT consecutive_failures, health_status, circuit_open_until FROM providers WHERE id = 'p1'")
      .first<{ consecutive_failures: number; health_status: string; circuit_open_until: number | null }>();
    expect(p1AfterExpired?.consecutive_failures).toBe(1);
    expect(p1AfterExpired?.health_status).toBe('degraded');
    expect(p1AfterExpired?.circuit_open_until).toBeNull();

    // 2. Concurrent failures within window increment atomically without lost updates (1 + 2 = 3 >= 2 -> opens circuit)
    await bundle.db.prepare("UPDATE routing_policies SET circuit_failure_threshold = 3").run();
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'c1' } }, 503));
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'c2' } }, 503));
    await Promise.all([
      app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'c1' }] }),
        },
        bundle.env,
        bundle.ctx,
      ),
      app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'c2' }] }),
        },
        bundle.env,
        bundle.ctx,
      ),
    ]);
    const p1Concurrent = await bundle.db
      .prepare("SELECT consecutive_failures, health_status, circuit_open_until FROM providers WHERE id = 'p1'")
      .first<{ consecutive_failures: number; health_status: string; circuit_open_until: number | null }>();
    expect(p1Concurrent?.consecutive_failures).toBe(3);
    expect(p1Concurrent?.health_status).toBe('cooldown');
    expect(p1Concurrent?.circuit_open_until).toBeGreaterThan(Date.now());

    // 3. Half-open probe failure doubles circuit_cooldown_seconds (60s * 2 = 120s)
    const pastOpen = Date.now() - 1000;
    await bundle.db.batch([
      bundle.db.prepare("UPDATE providers SET circuit_open_until = ? WHERE id = 'p1'").bind(pastOpen),
      bundle.db.prepare("UPDATE accounts SET circuit_open_until = ? WHERE id = 'acct_1'").bind(pastOpen),
    ]);
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'probe fail' } }, 503));
    await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'probe' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    const p1HalfOpen = await bundle.db
      .prepare("SELECT circuit_open_until FROM providers WHERE id = 'p1'")
      .first<{ circuit_open_until: number | null }>();
    expect(p1HalfOpen?.circuit_open_until).toBeGreaterThan(Date.now() + 90_000);

    // 4. End-to-end Gemini & Generic HTTP via /v1/chat/completions
    await bundle.db.prepare("UPDATE providers SET enabled = 1 WHERE id = 'p3'").run();
    mockFetch.enqueue(() => jsonResponse({ text: 'Generic E2E ok' }, 200));
    const genE2e = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'no-stream', messages: [{ role: 'user', content: 'hello generic' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(genE2e.status).toBe(200);
    expect(((await genE2e.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe('Generic E2E ok');

    await bundle.db
      .prepare(
        `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, timeout_ms, fallback_enabled, created_at, updated_at)
         VALUES ('p_gem', 'Gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini', 'x_goog_api_key', 10, 5000, 1, ?, ?)`,
      )
      .bind(now, now)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO accounts (id, provider_id, label, priority, enabled, health_status, created_at, updated_at)
         VALUES ('acct_gem', 'p_gem', 'Gem Acct', 100, 1, 'healthy', ?, ?)`,
      )
      .bind(now, now)
      .run();
    const gemEnc = await enc.encryptCredential('AIzaFakeGemSecret123', 'p_gem', 'cred_gem');
    await bundle.db
      .prepare(
        `INSERT INTO credentials (id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, created_at, updated_at)
         VALUES ('cred_gem', 'p_gem', 'acct_gem', 'gk', ?, 1, ?, 1, 'healthy', ?, ?)`,
      )
      .bind(gemEnc.ciphertext, gemEnc.fingerprint, now, now)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
         VALUES ('g_gem', 'gem-flash', 'Gem Flash', '{"text_chat":true}', 1, ?, ?)`,
      )
      .bind(now, now)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, created_at, updated_at)
         VALUES ('m_gem', 'p_gem', 'g_gem', 'gemini-2.5-flash', 'Gem 2.5', 'free', 1, '{"text_chat":true,"streaming":true,"params":{}}', ?, ?)`,
      )
      .bind(now, now)
      .run();

    mockFetch.enqueue(() =>
      jsonResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini E2E ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
      }),
    );
    const gemE2e = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gem-flash', messages: [{ role: 'user', content: 'hi gem' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(gemE2e.status).toBe(200);
    expect(gemE2e.headers.get('x-relaynest-provider')).toBe('Gemini');
    expect(((await gemE2e.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe('Gemini E2E ok');
  });
});
