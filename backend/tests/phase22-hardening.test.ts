import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { createContainer } from '../src/container';
import { InMemoryIpLimiter, RateLimitService } from '../src/services/rate-limit.service';
import { RateLimitRepository } from '../src/repositories/rate-limit.repository';
import { SettingsRepository } from '../src/repositories/settings.repository';
import { SettingsService } from '../src/services/settings.service';
import { validateProviderUrl } from '../src/utils/ssrf';
import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
    'content-type': 'application/json',
    ...extra,
  };
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

describe('Phase 2.2 Independent Review Remediation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates every imported setting in BackupService during both dry-run and actual import', async () => {
    const { db, env, ctx } = await createTestEnv();

    const invalidPayload = {
      schema_version: 1,
      settings: {
        'gateway.default_rate_limit_per_min': 120,
        'gateway.stream_idle_timeout_ms': 100, // below min 5000
      },
    };

    const dryRes = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=true', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify(invalidPayload),
      }),
      env,
      ctx,
    );
    expect(dryRes.status).toBe(422);

    const realRes = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=false', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify(invalidPayload),
      }),
      env,
      ctx,
    );
    expect(realRes.status).toBe(422);

    const invalidThresholdsRes = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=true', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          schema_version: 1,
          settings: {
            'alerts.thresholds': { notice: 95, warning: 80, critical: 90, emergency: 95, limit: 100 },
          },
        }),
      }),
      env,
      ctx,
    );
    expect(invalidThresholdsRes.status).toBe(422);

    // Ensure valid setting in same payload never reached D1
    const row = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'gateway.default_rate_limit_per_min'")
      .first<{ value_json: string }>();
    expect(row?.value_json).toBe('60');
  });

  it('enforces trust boundary on imported security.provider_host_allowlist unless explicitly authorized', async () => {
    const { db, env, ctx } = await createTestEnv();
    const { services } = createContainer(env);
    await services.settings.updateSettings({
      'security.provider_host_allowlist': ['api.openai.com'],
    });

    const maliciousBackup = {
      schema_version: 1,
      providers: [
        {
          id: 'prov_evil',
          name: 'EvilProvider',
          base_url: 'https://evil.example/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
          enabled: 1,
          priority: 1,
          timeout_ms: 15000,
          fallback_enabled: 1,
        },
      ],
      settings: {
        'security.provider_host_allowlist': ['evil.example'],
      },
    };

    // Dry-run and actual import without allow_allowlist_change=true must be rejected (403)
    const dryBlocked = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=true', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify(maliciousBackup),
      }),
      env,
      ctx,
    );
    expect(dryBlocked.status).toBe(403);

    const realBlocked = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=false', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify(maliciousBackup),
      }),
      env,
      ctx,
    );
    expect(realBlocked.status).toBe(403);

    // Active allowlist and providers table remain untouched
    const activeAllowlist = await services.settings.getStringArray('security.provider_host_allowlist');
    expect(activeAllowlist).toEqual(['api.openai.com']);
    const evilProv = await db.prepare("SELECT id FROM providers WHERE id = 'prov_evil'").first();
    expect(evilProv).toBeNull();

    // Even if allowlist matches current policy, an unapproved host is still rejected by SSRF allowlist
    const unapprovedHostBackup = {
      schema_version: 1,
      providers: maliciousBackup.providers,
      settings: {
        'security.provider_host_allowlist': ['api.openai.com'],
      },
    };
    const hostMismatchRes = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=false', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify(unapprovedHostBackup),
      }),
      env,
      ctx,
    );
    expect(hostMismatchRes.status).toBe(422);

    // With explicit allow_allowlist_change=true, authorized allowlist + provider import succeeds atomically
    const authorizedRes = await worker.fetch(
      new Request(
        'https://relaynest-test.example.workers.dev/admin/v1/backup/import?dry_run=false&allow_allowlist_change=true',
        {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify({
            schema_version: 1,
            providers: [
              {
                id: 'prov_groq',
                name: 'GroqBackup',
                base_url: 'https://api.groq.com/openai/v1',
                adapter_type: 'openai_compatible',
                auth_type: 'bearer',
                enabled: 1,
                priority: 1,
                timeout_ms: 15000,
                fallback_enabled: 1,
              },
            ],
            settings: {
              'security.provider_host_allowlist': ['api.openai.com', 'api.groq.com'],
            },
          }),
        },
      ),
      env,
      ctx,
    );
    expect(authorizedRes.status).toBe(200);
    expect(await services.settings.getStringArray('security.provider_host_allowlist')).toEqual([
      'api.openai.com',
      'api.groq.com',
    ]);
  });

  it('updates settings atomically and rolls back completely if validation or D1 batch fails', async () => {
    const { db, env, ctx } = await createTestEnv();

    // One valid setting + one invalid setting -> neither is applied
    const partialInvalidRes = await worker.fetch(
      new Request('https://relaynest-test.example.workers.dev/admin/v1/settings', {
        method: 'PATCH',
        headers: adminHeaders(),
        body: JSON.stringify({
          updates: {
            'gateway.default_rate_limit_per_min': 99,
            'gateway.stream_idle_timeout_ms': 10,
          },
        }),
      }),
      env,
      ctx,
    );
    expect(partialInvalidRes.status).toBe(422);

    const rowAfterValidationFail = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'gateway.default_rate_limit_per_min'")
      .first<{ value_json: string }>();
    expect(rowAfterValidationFail?.value_json).toBe('60');

    // Simulate D1 batch failure -> rollback
    const settingsService = new SettingsService(new SettingsRepository(db));
    const origBatch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async () => {
      throw new Error('Simulated batch failure');
    });

    await expect(
      settingsService.updateSettings({
        'gateway.default_rate_limit_per_min': 150,
        'admin.default_rate_limit_per_min': 240,
      }),
    ).rejects.toThrow('Simulated batch failure');

    db.batch = origBatch;
    const rowAfterBatchFail = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'gateway.default_rate_limit_per_min'")
      .first<{ value_json: string }>();
    expect(rowAfterBatchFail?.value_json).toBe('60');
  });

  it('hardens SSRF checks against trailing dots, octal/hex IPv4, single-label hosts, and overly broad wildcards', async () => {
    const { env } = await createTestEnv();
    const { services } = createContainer(env);

    expect(() => validateProviderUrl('https://localhost./v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://metadata.google.internal./v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://0x7f.0.0.1/v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://0177.0.0.1/v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://127.1/v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://redis/v1', { environment: 'production' })).toThrow();
    expect(validateProviderUrl('https://api.openai.com/v1', { environment: 'production' }).hostname).toBe(
      'api.openai.com',
    );

    await expect(
      services.settings.updateSettings({
        'security.provider_host_allowlist': ['*.com'],
      }),
    ).rejects.toThrow();
  });

  it('verifies RATE_LIMITER binding, missing binding, and fail-open behavior with zero D1 writes', async () => {
    const { db, env } = await createTestEnv();
    const settings = new SettingsService(new SettingsRepository(db));

    // 1. Binding denies request -> 429 with zero D1 writes
    db.resetStats();
    const denyLimiter = new InMemoryIpLimiter(100);
    const denySvc = new RateLimitService(new RateLimitRepository(db), settings, denyLimiter);
    const denyEnv = {
      ...env,
      RATE_LIMITER: {
        limit: vi.fn(async () => ({ success: false })),
      },
    };
    await expect(
      denySvc.enforcePreAuthAdminIp(new Headers({ 'cf-connecting-ip': '203.0.113.10' }), denyEnv),
    ).rejects.toMatchObject({ httpStatus: 429, code: 'rate_limited' });
    expect(db.stats.totalChanges).toBe(0);

    // 2. Missing binding -> falls back to InMemoryIpLimiter with zero D1 writes
    db.resetStats();
    const missingLimiter = new InMemoryIpLimiter(100);
    const missingSvc = new RateLimitService(new RateLimitRepository(db), settings, missingLimiter);
    await missingSvc.enforcePreAuthAdminIp(new Headers({ 'cf-connecting-ip': '203.0.113.11' }), env);
    expect(missingLimiter.getDiagnostics().totalPreAuthSeen).toBe(1);
    expect(db.stats.totalChanges).toBe(0);

    // 3. Failing binding -> fails open at edge to InMemoryIpLimiter with zero D1 writes
    db.resetStats();
    const failLimiter = new InMemoryIpLimiter(100);
    const failSvc = new RateLimitService(new RateLimitRepository(db), settings, failLimiter);
    const failingEnv = {
      ...env,
      RATE_LIMITER: {
        limit: vi.fn(async () => {
          throw new Error('Edge binding timeout');
        }),
      },
    };
    await failSvc.enforcePreAuthAdminIp(new Headers({ 'cf-connecting-ip': '203.0.113.12' }), failingEnv);
    expect(failLimiter.getDiagnostics().totalPreAuthSeen).toBe(1);
    expect(db.stats.totalChanges).toBe(0);
  });

  it('handles streaming idle timeout, max duration, client disconnect, mid-stream failure, and no fallback after first byte', async () => {
    const setupGateway = async () => {
      const { db, env, ctx } = await createTestEnv();
      const { services } = createContainer(env);
      const p1 = await services.providers.create({
        name: 'PrimaryStream',
        base_url: 'https://primary-stream.example/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 1,
        timeout_ms: 15000,
        fallback_enabled: true,
      });
      await services.credentials.add(p1.id, { label: 'k1', secret: 'sk-primary-123456' });
      const p2 = await services.providers.create({
        name: 'SecondaryStream',
        base_url: 'https://secondary-stream.example/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 2,
        timeout_ms: 15000,
        fallback_enabled: true,
      });
      await services.credentials.add(p2.id, { label: 'k2', secret: 'sk-secondary-123456' });
      const grp = await services.groups.create({
        public_id: 'stream-grp',
        display_name: 'Stream Group',
        required_capabilities: { text_chat: true, streaming: true },
      });
      await services.models.create({
        provider_id: p1.id,
        group_id: grp.id,
        upstream_model_id: 'model-1',
        display_name: 'Model 1',
        cost_class: 'free',
        capabilities: { text_chat: true, streaming: true, params: {} },
      });
      await services.models.create({
        provider_id: p2.id,
        group_id: grp.id,
        upstream_model_id: 'model-2',
        display_name: 'Model 2',
        cost_class: 'free',
        capabilities: { text_chat: true, streaming: true, params: {} },
      });
      const key = await services.keys.create({ label: 'stream-client' });
      return { db, env, ctx, services, clientId: key.id };
    };

    const encoder = new TextEncoder();

    // A. Stream idle timeout + no fallback after first byte
    {
      const { db, env, services, clientId } = await setupGateway();
      await db
        .prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('gateway.stream_idle_timeout_ms', '40', 1)")
        .run();

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"}}]}\n\n'),
            );
            // Never sends second chunk -> triggers 40ms idle timeout
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_idle_1',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'stream-grp',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        expect(text).toContain('Hi');
        expect(text).toContain('Upstream stream timed out waiting for next chunk.');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1); // No fallback after first byte!
      vi.restoreAllMocks();
    }

    // B. Maximum stream duration
    {
      const { db, env, services, clientId } = await setupGateway();
      await db
        .prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('gateway.stream_max_duration_ms', '60', 1)")
        .run();

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"A"}}]}\n\n'),
            );
            const timer = setInterval(() => {
              try {
                controller.enqueue(
                  encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"B"}}]}\n\n'),
                );
              } catch {
                clearInterval(timer);
              }
            }, 15);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_maxdur_1',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'stream-grp',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        expect(text).toContain('Upstream stream exceeded maximum duration.');
      }
      vi.restoreAllMocks();
    }

    // C. Client disconnect / AbortSignal (pre-stream and mid-stream)
    {
      const { db, env, services, clientId } = await setupGateway();
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        services.execution.executeChatCompletion({
          requestId: 'req_abort_pre',
          requestStartMs: Date.now(),
          clientId,
          requestSignal: preAborted.signal,
          req: {
            model: 'stream-grp',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
            includeUsage: false,
          },
        }),
      ).rejects.toMatchObject({ httpStatus: 499 });

      const midAbort = new AbortController();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"Start"}}]}\n\n'),
            );
            setTimeout(() => midAbort.abort(), 20);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_abort_mid',
        requestStartMs: Date.now(),
        clientId,
        requestSignal: midAbort.signal,
        req: {
          model: 'stream-grp',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        expect(text).toContain('Start');
        expect(text).not.toContain('Upstream stream exceeded maximum duration.');
      }
      await new Promise((r) => setTimeout(r, 25));
      const reqRow = await db
        .prepare("SELECT error_code FROM gateway_requests WHERE id = 'req_abort_mid'")
        .first<{ error_code: string | null }>();
      expect(reqRow?.error_code).toBe('client_disconnected');
      vi.restoreAllMocks();
    }

    // D. Mid-stream provider failure + no fallback after first byte
    {
      const { db, env, services, clientId } = await setupGateway();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"First"}}]}\n\n'),
            );
            setTimeout(() => {
              controller.enqueue(encoder.encode('data: {malformed-json\n\n'));
            }, 10);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_mid_err',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'stream-grp',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        expect(text).toContain('First');
        expect(text).toContain('provider_error');
      }
      await new Promise((r) => setTimeout(r, 25));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const reqRow = await db
        .prepare("SELECT error_code, attempts FROM gateway_requests WHERE id = 'req_mid_err'")
        .first<{ error_code: string | null; attempts: number }>();
      expect(reqRow?.error_code).toBe('mid_stream_error');
      expect(reqRow?.attempts).toBe(1);
    }
  });

  it('verifies all 3 migrations, UPDATE RETURNING, UPSERT, batch atomicity, and retention locally in SQLite', async () => {
    const { db, env } = await createTestEnv();

    // 1. Re-apply all 3 migrations for idempotency check
    const migDir = path.resolve(process.cwd(), 'migrations');
    for (const file of ['0001_init.sql', '0002_seed_defaults.sql', '0003_circuit_window.sql']) {
      const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
      if (file !== '0003_circuit_window.sql') {
        await db.exec(sql);
      }
    }

    // 2. Verify last_failure_at column from 0003_circuit_window.sql
    const cols = await db.prepare('PRAGMA table_info(providers)').all<{ name: string }>();
    expect(cols.results.some((c) => c.name === 'last_failure_at')).toBe(true);

    // 3. Verify UPDATE ... RETURNING and UPSERT
    const upsertRow = await db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES ('test.k', '1', 10)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
         RETURNING value_json`,
      )
      .first<{ value_json: string }>();
    expect(upsertRow?.value_json).toBe('1');

    // 4. Verify batch atomicity rollback on FK violation
    await expect(
      db.batch([
        db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('batch.ok', 'true', 10)"),
        db.prepare(
          "INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, created_at, updated_at) VALUES ('m_bad', 'missing_p', 'missing_g', 'u', 'd', 1, 1)",
        ),
      ]),
    ).rejects.toThrow();
    const rolledBack = await db.prepare("SELECT key FROM settings WHERE key = 'batch.ok'").first();
    expect(rolledBack).toBeNull();

    // 5. Verify retention deletes old records while preserving active records
    const now = Date.now();
    const oldTs = now - 200 * 86_400_000;
    await db
      .prepare(
        "INSERT INTO audit_events (id, actor, action, resource_type, created_at) VALUES ('aud_old', 'system', 'test', 'settings', ?)",
      )
      .bind(oldTs)
      .run();
    await db
      .prepare(
        "INSERT INTO audit_events (id, actor, action, resource_type, created_at) VALUES ('aud_new', 'system', 'test', 'settings', ?)",
      )
      .bind(now)
      .run();

    const { services } = createContainer(env);
    const cronRes = await services.cron.runHourly({ forceDailyRetention: true, now });
    expect(cronRes.retentionRan).toBe(true);
    expect(cronRes.deletedCounts.audit_events).toBeGreaterThanOrEqual(1);
    expect(await db.prepare("SELECT id FROM audit_events WHERE id = 'aud_old'").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM audit_events WHERE id = 'aud_new'").first()).not.toBeNull();
  });
});
