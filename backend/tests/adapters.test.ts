import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdapterExecutionContext, NormalizedChatRequest } from '../src/adapters/adapter.interface';
import { resolveAdapter } from '../src/adapters';
import { MockFetchController, jsonResponse, sseResponse } from './helpers/mock-fetch';

function loadFixture(name: string): Record<string, unknown> {
  const raw = fs.readFileSync(
    path.resolve(process.cwd(), 'tests/fixtures/providers', `${name}.json`),
    'utf8',
  );
  return JSON.parse(raw) as Record<string, unknown>;
}

const openAiFixture = loadFixture('openai-compatible');
const openRouterFixture = loadFixture('openrouter');
const groqFixture = loadFixture('groq');
const cerebrasFixture = loadFixture('cerebras');
const geminiFixture = loadFixture('gemini');
const genericFixture = loadFixture('generic-http');

function makeCtx(overrides: Partial<AdapterExecutionContext['provider']> = {}, extra?: Record<string, unknown>): AdapterExecutionContext {
  return {
    provider: {
      id: 'p1',
      name: 'MockProvider',
      baseUrl: 'https://api.example.com/v1',
      authType: 'bearer',
      authHeaderName: null,
      requestPath: null,
      extraHeaders: {},
      timeoutMs: 5000,
      ...overrides,
    },
    credential: { plaintextSecret: 'sk-test-secret-do-not-leak-0000' },
    requestId: 'req_test_1',
    modelMetadata: extra,
  };
}

const sampleReq: NormalizedChatRequest = {
  model: 'llama-3.3-70b',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hi' },
  ],
  temperature: 0.2,
  maxTokens: 100,
  stream: false,
  includeUsage: true,
};

async function drainSse(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe('Provider Adapters & Stream Translation', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  it('OpenAI-Compatible adapter translates requests, usage present/absent, errors, and SSE streams', async () => {
    const adapter = resolveAdapter('openai_compatible', 'https://api.openai.com/v1', 'CustomOAI');
    const ctx = makeCtx({ baseUrl: 'https://api.openai.com/v1' });

    const call = adapter.buildChatCall(ctx, sampleReq);
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call.headers.authorization).toBe('Bearer sk-test-secret-do-not-leak-0000');

    const resWithUsage = adapter.parseChatResult(
      ctx,
      200,
      new Headers(),
      JSON.stringify(openAiFixture.chat_success),
    );
    expect(resWithUsage.choices[0]?.content).toBe('Hello from OpenAI-compatible mock.');
    expect(resWithUsage.usage).toEqual({
      inputTokens: 12,
      outputTokens: 7,
      totalTokens: 19,
      source: 'provider_reported',
    });

    // Does NOT fabricate usage if provider omits it
    const resNoUsage = adapter.parseChatResult(
      ctx,
      200,
      new Headers(),
      JSON.stringify(openAiFixture.chat_success_no_usage),
    );
    expect(resNoUsage.usage).toBeNull();

    // Malformed body rejects safely
    expect(() => adapter.parseChatResult(ctx, 200, new Headers(), 'not-json')).toThrow();

    // Error classifications & secret redaction
    const err429 = adapter.classifyError(
      ctx,
      429,
      new Headers({ 'retry-after': '12' }),
      JSON.stringify(openAiFixture.error_429),
    );
    expect(err429.retryable).toBe(true);
    expect(err429.retryAfterSeconds).toBe(12);

    const err401 = adapter.classifyError(ctx, 401, new Headers(), JSON.stringify(openAiFixture.error_401));
    expect(err401.credentialInvalid).toBe(true);
    expect(err401.messageSafe).not.toContain('sk-upstream-1234567890');

    const err400 = adapter.classifyError(ctx, 400, new Headers(), JSON.stringify(openAiFixture.error_400));
    expect(err400.retryable).toBe(false);

    // Streaming SSE translation preserves text & rewrites model + id + catches usage
    let capturedUsage: unknown = null;
    const hooks = {
      onUsage: (u: unknown) => {
        capturedUsage = u;
      },
    };
    const sse = sseResponse(openAiFixture.sse_chunks as string[]);
    const translator = adapter.createStreamTranslator!(
      'fast-group',
      'chatcmpl-rn_1',
      true,
      hooks,
    );
    const output = await drainSse(sse.body!.pipeThrough(translator));
    expect(output).toContain('"model":"fast-group"');
    expect(output).toContain('"id":"chatcmpl-rn_1"');
    expect(output).toContain('Hello ');
    expect(output).toContain('data: [DONE]');
    expect(capturedUsage).toMatchObject({ inputTokens: 9, outputTokens: 2, totalTokens: 11 });
  });

  it('OpenRouter adapter tests /key quota extraction & x-ratelimit headers', async () => {
    const adapter = resolveAdapter('openai_compatible', 'https://openrouter.ai/api/v1', 'OpenRouter');
    const ctx = makeCtx({ name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' });

    const res = adapter.parseChatResult(
      ctx,
      200,
      new Headers(openRouterFixture.headers as Record<string, string>),
      JSON.stringify(openRouterFixture.chat_success),
    );
    expect(res.quotaSnapshots?.length).toBeGreaterThan(0);
    expect(res.quotaSnapshots?.[0]?.limitValue).toBe(20);
    expect(res.quotaSnapshots?.[0]?.remainingValue).toBe(19);

    mockFetch.enqueue(() =>
      jsonResponse(
        openRouterFixture.key_info,
        200,
        openRouterFixture.headers as Record<string, string>,
      ),
    );
    const testRes = await adapter.testConnection(ctx);
    expect(testRes.ok).toBe(true);
    expect(testRes.quotaSnapshots?.some((q) => q.source === 'provider_api' && q.remainingValue === 185)).toBe(true);
    expect(mockFetch.calls[0]?.url).toBe('https://openrouter.ai/api/v1/key');
  });

  it('Groq adapter parses duration reset headers on 429 & quota headers', () => {
    const adapter = resolveAdapter('openai_compatible', 'https://api.groq.com/openai/v1', 'Groq');
    const ctx = makeCtx({ name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' });

    const res = adapter.parseChatResult(
      ctx,
      200,
      new Headers(groqFixture.headers as Record<string, string>),
      JSON.stringify(groqFixture.chat_success),
    );
    expect(res.quotaSnapshots?.length).toBe(2);

    const err429 = adapter.classifyError(
      ctx,
      429,
      new Headers({ 'x-ratelimit-reset-requests': '1m15s' }),
      'rate limited',
    );
    expect(err429.retryable).toBe(true);
    expect(err429.retryAfterSeconds).toBe(75);
  });

  it('Cerebras adapter extracts daily request / minute token headers & streams cleanly without usage', async () => {
    const adapter = resolveAdapter('openai_compatible', 'https://api.cerebras.ai/v1', 'Cerebras');
    const ctx = makeCtx({ name: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1' });

    const res = adapter.parseChatResult(
      ctx,
      200,
      new Headers(cerebrasFixture.headers as Record<string, string>),
      JSON.stringify(cerebrasFixture.chat_success),
    );
    expect(res.quotaSnapshots?.[0]?.period).toBe('day');
    expect(res.quotaSnapshots?.[0]?.limitValue).toBe(14400);

    let gotUsage = false;
    const sse = sseResponse(cerebrasFixture.sse_no_usage_chunks as string[]);
    const translator = adapter.createStreamTranslator!('fast', 'chatcmpl-cer', false, {
      onUsage: () => {
        gotUsage = true;
      },
    });
    const out = await drainSse(sse.body!.pipeThrough(translator));
    expect(out).toContain('stream');
    expect(out).toContain('data: [DONE]');
    expect(gotUsage).toBe(false);
  });

  it('Google Gemini adapter maps systemInstruction/roles, errors, /models discovery, and SSE streams', async () => {
    const adapter = resolveAdapter('gemini', 'https://generativelanguage.googleapis.com/v1beta', 'Gemini');
    const ctx = makeCtx({
      name: 'Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      authType: 'x_goog_api_key',
    });

    const call = adapter.buildChatCall(ctx, { ...sampleReq, model: 'gemini-2.5-flash' });
    expect(call.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(call.headers['x-goog-api-key']).toBe('sk-test-secret-do-not-leak-0000');
    expect((call.body as Record<string, unknown>).systemInstruction).toBeTruthy();

    const parsed = adapter.parseChatResult(ctx, 200, new Headers(), JSON.stringify(geminiFixture.chat_success));
    expect(parsed.choices[0]?.content).toBe('Gemini 2.5 Flash response.');
    expect(parsed.choices[0]?.finishReason).toBe('stop');
    expect(parsed.usage).toEqual({
      inputTokens: 14,
      outputTokens: 6,
      totalTokens: 20,
      source: 'provider_reported',
    });

    const err429 = adapter.classifyError(
      ctx,
      429,
      new Headers(),
      JSON.stringify(geminiFixture.error_resource_exhausted),
    );
    expect(err429.retryable).toBe(true);
    expect(err429.providerCode).toBe('RESOURCE_EXHAUSTED');

    const err401 = adapter.classifyError(
      ctx,
      401,
      new Headers(),
      JSON.stringify(geminiFixture.error_unauthenticated),
    );
    expect(err401.credentialInvalid).toBe(true);

    // Remote models strips models/ prefix cleanly
    mockFetch.enqueue(() => jsonResponse(geminiFixture.remote_models, 200));
    const remote = await adapter.listRemoteModels!(ctx);
    expect(remote[0]?.id).toBe('gemini-2.5-flash');

    // Gemini SSE -> OpenAI SSE translation
    let gemUsage: unknown = null;
    const sse = sseResponse(geminiFixture.sse_chunks as string[]);
    const translator = adapter.createStreamTranslator!('smart-group', 'chatcmpl-gem', true, {
      onUsage: (u) => {
        gemUsage = u;
      },
    });
    const out = await drainSse(sse.body!.pipeThrough(translator));
    expect(out).toContain('Gemini ');
    expect(out).toContain('stream!');
    expect(out).toContain('data: [DONE]');
    expect(gemUsage).toMatchObject({ inputTokens: 11, outputTokens: 2, totalTokens: 13 });
  });

  it('Generic HTTP adapter renders templates safely and maps JSON responses without streaming', () => {
    const adapter = resolveAdapter('generic_http', 'https://custom.example.com', 'Custom');
    expect(adapter.capabilities.streaming).toBe(false);
    const ctx = makeCtx(
      {
        name: 'Custom',
        baseUrl: 'https://custom.example.com',
        authType: 'custom_header',
        authHeaderName: 'x-api-key',
      },
      { generic_http: genericFixture.mapping },
    );

    const call = adapter.buildChatCall(ctx, sampleReq);
    expect(call.url).toBe('https://custom.example.com/infer');
    expect(call.headers['x-api-key']).toBe('sk-test-secret-do-not-leak-0000');
    expect(call.body).toEqual({
      prompt: 'Hi',
      system: 'Be brief.',
      temp: 0.2,
      max_tokens: 100,
    });

    const parsed = adapter.parseChatResult(ctx, 200, new Headers(), JSON.stringify(genericFixture.chat_success));
    expect(parsed.choices[0]?.content).toBe('Generic HTTP normalized answer.');
    expect(parsed.usage).toEqual({
      inputTokens: 9,
      outputTokens: 4,
      totalTokens: 13,
      source: 'provider_reported',
    });
  });
});
