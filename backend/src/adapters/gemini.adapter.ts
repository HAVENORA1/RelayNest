import type {
  AdapterCapabilities,
  AdapterExecutionContext,
  AdapterTestResult,
  NormalizedChatRequest,
  NormalizedChatResult,
  NormalizedProviderError,
  ProviderAdapter,
  ProviderCall,
  RemoteModel,
  StreamTranslationHooks,
  UsageReport,
} from './adapter.interface';
import {
  buildAuthHeaders,
  classifyStandardHttpError,
  extractJsonErrorCode,
  joinProviderUrl,
  safeErrorMessage,
} from './normalize';
import { createGeminiSseTranslator } from './streaming';
import { parseRetryAfterSeconds } from '../utils/time';

const MAX_PROVIDER_BODY_BYTES = 4 * 1024 * 1024;

function mapGeminiFinishReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
      return 'content_filter';
    default:
      return 'stop';
  }
}

export class GeminiAdapter implements ProviderAdapter {
  readonly type = 'gemini' as const;
  readonly providerKey = 'gemini';
  readonly capabilities: AdapterCapabilities = {
    textChat: true,
    streaming: true,
    params: {
      temperature: true,
      top_p: true,
      max_tokens: true,
      stop: true,
      presence_penalty: false,
      frequency_penalty: false,
      seed: false,
      user: false,
    },
    roles: { system: true, user: true, assistant: true },
  };

  buildChatCall(ctx: AdapterExecutionContext, req: NormalizedChatRequest): ProviderCall {
    const cleanModel = encodeURIComponent(req.model);
    const suffix = req.stream
      ? `/models/${cleanModel}:streamGenerateContent?alt=sse`
      : `/models/${cleanModel}:generateContent`;

    const systemTexts: string[] = [];
    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

    for (const msg of req.messages) {
      if (msg.role === 'system') {
        if (msg.content.length > 0) systemTexts.push(msg.content);
        continue;
      }
      const geminiRole: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
      const last = contents[contents.length - 1];
      if (last && last.role === geminiRole) {
        last.parts.push({ text: msg.content });
      } else {
        contents.push({ role: geminiRole, parts: [{ text: msg.content }] });
      }
    }

    const body: Record<string, unknown> = { contents };
    if (systemTexts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
    }

    const generationConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.topP !== undefined) generationConfig.topP = req.topP;
    if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
    if (req.stop !== undefined) generationConfig.stopSequences = req.stop;
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    return {
      url: joinProviderUrl(ctx.provider.baseUrl, suffix),
      method: 'POST',
      headers: buildAuthHeaders(ctx),
      body,
    };
  }

  parseChatResult(
    _ctx: AdapterExecutionContext,
    _status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedChatResult {
    if (bodyText.length > MAX_PROVIDER_BODY_BYTES || bodyText.trim().length === 0) {
      throw new Error('Upstream Gemini returned an empty or oversized response.');
    }

    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const promptFeedback = parsed.promptFeedback as Record<string, unknown> | undefined;
    if (promptFeedback?.blockReason) {
      throw new Error(`Prompt blocked (${String(promptFeedback.blockReason)})`);
    }

    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
    if (candidates.length === 0) {
      throw new Error('Upstream Gemini response contained no candidates.');
    }

    const cand = candidates[0] as Record<string, unknown>;
    const content = (cand.content ?? {}) as Record<string, unknown>;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const text = parts
      .map((p) => (p && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, unknown>).text : ''))
      .join('');

    let usage: UsageReport | null = null;
    const um = parsed.usageMetadata as Record<string, unknown> | undefined;
    if (um && typeof um === 'object') {
      const inputTokens = typeof um.promptTokenCount === 'number' ? um.promptTokenCount : null;
      const outputTokens = typeof um.candidatesTokenCount === 'number' ? um.candidatesTokenCount : null;
      const totalTokens =
        typeof um.totalTokenCount === 'number'
          ? um.totalTokenCount
          : inputTokens !== null && outputTokens !== null
            ? inputTokens + outputTokens
            : null;
      if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
        usage = {
          inputTokens,
          outputTokens,
          totalTokens,
          source: 'provider_reported',
        };
      }
    }

    return {
      id: `gem_${crypto.randomUUID()}`,
      upstreamModel: typeof parsed.modelVersion === 'string' ? parsed.modelVersion : '',
      created: Math.floor(Date.now() / 1000),
      choices: [
        {
          index: 0,
          role: 'assistant',
          content: text,
          finishReason: mapGeminiFinishReason(cand.finishReason),
        },
      ],
      usage,
      providerRequestId: headers.get('x-request-id') ?? undefined,
    };
  }

  classifyError(
    _ctx: AdapterExecutionContext,
    status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedProviderError {
    const info = extractJsonErrorCode(bodyText);
    const geminiStatus = info.status?.toUpperCase();
    const retryAfter = parseRetryAfterSeconds(headers.get('retry-after'));

    if (geminiStatus === 'RESOURCE_EXHAUSTED' || status === 429) {
      return {
        httpStatus: 502,
        providerStatus: status,
        providerCode: geminiStatus ?? 'RESOURCE_EXHAUSTED',
        messageSafe: 'Upstream Gemini rate limit reached.',
        retryable: true,
        retryAfterSeconds: retryAfter,
      };
    }

    if (geminiStatus === 'UNAUTHENTICATED' || geminiStatus === 'PERMISSION_DENIED' || status === 401 || status === 403) {
      return {
        httpStatus: 502,
        providerStatus: status,
        providerCode: geminiStatus ?? 'UNAUTHENTICATED',
        messageSafe: 'Upstream Gemini rejected the configured API key.',
        retryable: true,
        credentialInvalid: true,
      };
    }

    if (geminiStatus === 'DEADLINE_EXCEEDED' || status === 504) {
      return {
        httpStatus: 504,
        providerStatus: status,
        providerCode: geminiStatus ?? 'DEADLINE_EXCEEDED',
        messageSafe: 'Upstream Gemini request timed out.',
        retryable: true,
      };
    }

    if (geminiStatus === 'UNAVAILABLE' || status === 500 || status === 503) {
      return {
        httpStatus: 502,
        providerStatus: status,
        providerCode: geminiStatus ?? `HTTP_${status}`,
        messageSafe: 'Upstream Gemini service is temporarily unavailable.',
        retryable: true,
        retryAfterSeconds: retryAfter,
      };
    }

    if (geminiStatus === 'INVALID_ARGUMENT' || geminiStatus === 'NOT_FOUND' || status === 400 || status === 404) {
      return {
        httpStatus: 502,
        providerStatus: status,
        providerCode: geminiStatus ?? `HTTP_${status}`,
        messageSafe: info.message
          ? `Upstream Gemini rejected request: ${safeErrorMessage(info.message, 'invalid argument')}`
          : `Upstream Gemini rejected request (HTTP ${status}).`,
        retryable: false,
      };
    }

    return classifyStandardHttpError(status, headers, bodyText);
  }

  async testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult> {
    const start = Date.now();
    const url = joinProviderUrl(ctx.provider.baseUrl, '/models');
    const headers = buildAuthHeaders(ctx);
    delete headers['content-type'];

    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: signal ?? AbortSignal.timeout(ctx.provider.timeoutMs),
    });

    const latencyMs = Date.now() - start;
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, latencyMs, messageSafe: 'Gemini returned an unexpected redirect.' };
    }
    const text = await res.text();
    if (!res.ok) {
      const classified = this.classifyError(ctx, res.status, res.headers, text);
      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
    }

    return { ok: true, latencyMs, messageSafe: `Connected to Gemini (${res.status})` };
  }

  async listRemoteModels(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<RemoteModel[]> {
    const url = joinProviderUrl(ctx.provider.baseUrl, '/models');
    const headers = buildAuthHeaders(ctx);
    delete headers['content-type'];

    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: signal ?? AbortSignal.timeout(ctx.provider.timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('Gemini returned an unexpected redirect.');
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(safeErrorMessage(text, `HTTP ${res.status}`));
    }
    const parsed = JSON.parse(text) as { models?: Array<Record<string, unknown>> };
    const list = Array.isArray(parsed.models) ? parsed.models : [];
    return list
      .filter((item) => typeof item.name === 'string')
      .map((item) => {
        const rawName = String(item.name);
        const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
        return {
          id,
          displayName: typeof item.displayName === 'string' ? item.displayName : id,
          contextLength: typeof item.inputTokenLimit === 'number' ? item.inputTokenLimit : null,
          costClassHint: 'unknown' as const,
        };
      });
  }

  createStreamTranslator(
    requestedPublicModel: string,
    completionId: string,
    includeUsage: boolean,
    hooks?: StreamTranslationHooks,
  ): TransformStream<Uint8Array, Uint8Array> {
    return createGeminiSseTranslator(requestedPublicModel, completionId, includeUsage, hooks);
  }
}
