import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContainer } from '../src/container';
import { RateLimitRepository } from '../src/repositories/rate-limit.repository';
import { SettingsRepository } from '../src/repositories/settings.repository';
import { InMemoryIpLimiter, RateLimitService } from '../src/services/rate-limit.service';
import { SettingsService } from '../src/services/settings.service';
import { validateAllowlistPattern } from '../src/utils/public-suffix';
import { validateProviderUrl } from '../src/utils/ssrf';
import { createTestEnv } from './helpers/test-env';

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

describe('Phase 2.3 Consistency & Streaming Edge-Case Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ignores client-supplied x-forwarded-for and x-real-ip in production when cf-connecting-ip is missing', async () => {
    const { db, env } = await createTestEnv({ ENVIRONMENT: 'production' });
    const settings = new SettingsService(new SettingsRepository(db));
    const limiter = new InMemoryIpLimiter(100);
    const svc = new RateLimitService(new RateLimitRepository(db), settings, limiter);

    db.resetStats();
    // 30 requests with different spoofed x-forwarded-for / x-real-ip must all share admin_ip:unknown (limit 30)
    for (let i = 0; i < 30; i += 1) {
      await svc.enforcePreAuthAdminIp(
        new Headers({
          'x-forwarded-for': `198.51.100.${i + 1}`,
          'x-real-ip': `198.51.100.${i + 1}`,
        }),
        env,
      );
    }
    await expect(
      svc.enforcePreAuthAdminIp(
        new Headers({
          'x-forwarded-for': '203.0.113.99',
          'x-real-ip': '203.0.113.99',
        }),
        env,
      ),
    ).rejects.toMatchObject({ httpStatus: 429, code: 'rate_limited' });

    expect(limiter.getDiagnostics().trackedKeys).toBe(1);
    expect(db.stats.totalChanges).toBe(0);
  });

  it('rejects ip6-localhost and ip6-loopback in SSRF validator', () => {
    expect(() => validateProviderUrl('https://ip6-localhost/v1', { environment: 'production' })).toThrow();
    expect(() => validateProviderUrl('https://ip6-loopback/v1', { environment: 'production' })).toThrow();
  });

  it('rejects public-suffix and multi-tenant wildcards in allowlist validation and runtime matching', async () => {
    const { db } = await createTestEnv();
    const settings = new SettingsService(new SettingsRepository(db));

    const forbiddenPatterns = [
      '*.com',
      '*.uk',
      '*.co.uk',
      '*.org.uk',
      '*.ac.uk',
      '*.com.au',
      '*.co.jp',
      '*.com.br',
      '*.co.in',
      '*.or.kr',
      '*.workers.dev',
      '*.github.io',
      '*.s3.amazonaws.com',
      '*.*.openai.com',
      'api.*.com',
      'co.uk',
    ];
    for (const pattern of forbiddenPatterns) {
      expect(validateAllowlistPattern(pattern)).not.toBeNull();
      await expect(
        settings.updateSettings({
          'security.provider_host_allowlist': [pattern],
        }),
      ).rejects.toMatchObject({ httpStatus: 422, code: 'validation_failed' });
    }

    // Even if an unsafe public-suffix wildcard existed in storage, runtime allowlist matcher refuses it
    expect(() =>
      validateProviderUrl('https://evil.co.uk/v1', {
        environment: 'production',
        hostAllowlist: ['*.co.uk'],
      }),
    ).toThrow();

    // Legitimate registrable provider wildcards and exact hosts remain allowed
    const validPatterns = [
      '*.openai.com',
      '*.api.openai.com',
      '*.huggingface.co',
      '*.bbc.co.uk',
      'api.groq.com',
    ];
    for (const pattern of validPatterns) {
      expect(validateAllowlistPattern(pattern)).toBeNull();
    }
    await settings.updateSettings({
      'security.provider_host_allowlist': validPatterns,
    });
    expect(validateProviderUrl('https://us.openai.com/v1', {
      environment: 'production',
      hostAllowlist: validPatterns,
    }).hostname).toBe('us.openai.com');
  });

  it('cancels upstream reader on downstream stream.cancel(), avoids duplicate [DONE], and closes cleanly on mid-stream error', async () => {
    const setupStream = async () => {
      const { db, env } = await createTestEnv();
      const { services } = createContainer(env);
      const p1 = await services.providers.create({
        name: 'PrimaryP23',
        base_url: 'https://primary-p23.example/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 1,
        timeout_ms: 15000,
        fallback_enabled: true,
      });
      await services.credentials.add(p1.id, { label: 'k1', secret: 'sk-p23-123456' });
      const p2 = await services.providers.create({
        name: 'SecondaryP23',
        base_url: 'https://secondary-p23.example/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority: 2,
        timeout_ms: 15000,
        fallback_enabled: true,
      });
      await services.credentials.add(p2.id, { label: 'k2', secret: 'sk-p23-234567' });
      const grp = await services.groups.create({
        public_id: 'p23-stream',
        display_name: 'P23 Stream',
        required_capabilities: { text_chat: true, streaming: true },
      });
      await services.models.create({
        provider_id: p1.id,
        group_id: grp.id,
        upstream_model_id: 'm1',
        display_name: 'M1',
        cost_class: 'free',
        capabilities: { text_chat: true, streaming: true, params: {} },
      });
      await services.models.create({
        provider_id: p2.id,
        group_id: grp.id,
        upstream_model_id: 'm2',
        display_name: 'M2',
        cost_class: 'free',
        capabilities: { text_chat: true, streaming: true, params: {} },
      });
      const key = await services.keys.create({ label: 'p23-key' });
      return { db, services, clientId: key.id };
    };

    const encoder = new TextEncoder();

    // 1. Downstream cancellation cancels upstream reader
    {
      const { db, services, clientId } = await setupStream();
      let upstreamCancelled = false;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n'),
            );
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_downstream_cancel',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'p23-stream',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const reader = outcome.stream.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        await reader.cancel('consumer_cancelled');
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(upstreamCancelled).toBe(true);
      const row = await db
        .prepare("SELECT error_code FROM gateway_requests WHERE id = 'req_downstream_cancel'")
        .first<{ error_code: string | null }>();
      expect(row?.error_code).toBe('client_disconnected');
      vi.restoreAllMocks();
    }

    // 2. No duplicate [DONE] completion event & clean writer closure
    {
      const { services, clientId } = await setupStream();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"id":"1","choices":[{"index":0,"delta":{"content":"Ok"}}]}\n\ndata: [DONE]\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_no_dup_done',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'p23-stream',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        const matches = text.match(/data: \[DONE\]/g) ?? [];
        expect(matches.length).toBe(1);
      }
      vi.restoreAllMocks();
    }

    // 3. Mid-stream readable error closes stream cleanly with SSE error event and no fallback
    {
      const { db, services, clientId } = await setupStream();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"Chunk1"}}]}\n\n'),
            );
            setTimeout(() => controller.error(new Error('connection reset')), 10);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const outcome = await services.execution.executeChatCompletion({
        requestId: 'req_mid_throw',
        requestStartMs: Date.now(),
        clientId,
        req: {
          model: 'p23-stream',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          includeUsage: false,
        },
      });
      expect(outcome.mode).toBe('stream');
      if (outcome.mode === 'stream') {
        const text = await readStreamText(outcome.stream);
        expect(text).toContain('Chunk1');
        expect(text).toContain('provider_error');
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const row = await db
        .prepare("SELECT error_code, attempts FROM gateway_requests WHERE id = 'req_mid_throw'")
        .first<{ error_code: string | null; attempts: number }>();
      expect(row?.error_code).toBe('mid_stream_error');
      expect(row?.attempts).toBe(1);
    }
  });
});
