import type {
  AdapterCapabilities,
  AdapterExecutionContext,
  AdapterTestResult,
  ExtractedQuotaSnapshot,
  NormalizedChatRequest,
  NormalizedChatResult,
  NormalizedProviderError,
  ProviderAdapter,
  ProviderCall,
  RemoteModel,
  StreamTranslationHooks,
  UsageReport,
} from './adapter.interface';
import { buildAuthHeaders, classifyStandardHttpError, joinProviderUrl, safeErrorMessage } from './normalize';
import { createOpenAISseTranslator } from './streaming';

const MAX_PROVIDER_BODY_BYTES = 4 * 1024 * 1024;

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly type = 'openai_compatible' as const;
  readonly providerKey: string = 'openai_compatible';
  readonly capabilities: AdapterCapabilities = {
    textChat: true,
    streaming: true,
    params: {
      temperature: true,
      top_p: true,
      max_tokens: true,
      stop: true,
      presence_penalty: true,
      frequency_penalty: true,
      seed: true,
      user: true,
    },
    roles: { system: true, user: true, assistant: true },
  };

  protected extractQuotaSnapshots(_headers: Headers): ExtractedQuotaSnapshot[] {
    return [];
  }

  buildChatCall(ctx: AdapterExecutionContext, req: NormalizedChatRequest): ProviderCall {
    const path = ctx.provider.requestPath || '/chat/completions';
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream: req.stream,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.stop !== undefined) body.stop = req.stop;
    if (req.presencePenalty !== undefined) body.presence_penalty = req.presencePenalty;
    if (req.frequencyPenalty !== undefined) body.frequency_penalty = req.frequencyPenalty;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.user !== undefined) body.user = req.user;
    if (req.stream && req.includeUsage) {
      body.stream_options = { include_usage: true };
    }

    return {
      url: joinProviderUrl(ctx.provider.baseUrl, path),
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
      throw new Error('Upstream provider returned an empty or oversized response body.');
    }
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const rawChoices = Array.isArray(parsed.choices) ? parsed.choices : [];
    if (rawChoices.length === 0) {
      throw new Error('Upstream provider response contained no choices.');
    }

    const choices = rawChoices.map((c, idx) => {
      const item = (c ?? {}) as Record<string, unknown>;
      const msg = (item.message ?? {}) as Record<string, unknown>;
      const content = typeof msg.content === 'string' ? msg.content : '';
      return {
        index: typeof item.index === 'number' ? item.index : idx,
        role: 'assistant' as const,
        content,
        finishReason: typeof item.finish_reason === 'string' ? item.finish_reason : null,
      };
    });

    let usage: UsageReport | null = null;
    if (parsed.usage && typeof parsed.usage === 'object') {
      const u = parsed.usage as Record<string, unknown>;
      const inputTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : null;
      const outputTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : null;
      const totalTokens =
        typeof u.total_tokens === 'number'
          ? u.total_tokens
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

    const quotaSnapshots = this.extractQuotaSnapshots(headers);

    return {
      id: typeof parsed.id === 'string' ? parsed.id : `upstream_${crypto.randomUUID()}`,
      upstreamModel: typeof parsed.model === 'string' ? parsed.model : '',
      created: typeof parsed.created === 'number' ? parsed.created : Math.floor(Date.now() / 1000),
      choices,
      usage,
      providerRequestId: headers.get('x-request-id') ?? (typeof parsed.id === 'string' ? parsed.id : undefined),
      quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
    };
  }

  classifyError(
    _ctx: AdapterExecutionContext,
    status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedProviderError {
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
      return { ok: false, latencyMs, messageSafe: 'Provider returned an unexpected redirect.' };
    }
    const text = await res.text();
    if (!res.ok) {
      const classified = this.classifyError(ctx, res.status, res.headers, text);
      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
    }
    const quotaSnapshots = this.extractQuotaSnapshots(res.headers);
    return {
      ok: true,
      latencyMs,
      messageSafe: `Connected (${res.status})`,
      quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
    };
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
      throw new Error('Provider returned an unexpected redirect.');
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(safeErrorMessage(text, `HTTP ${res.status}`));
    }
    const parsed = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
    const list = Array.isArray(parsed.data) ? parsed.data : [];
    return list
      .filter((item) => typeof item.id === 'string')
      .map((item) => ({
        id: String(item.id),
        displayName: typeof item.name === 'string' ? item.name : String(item.id),
        contextLength: typeof item.context_length === 'number' ? item.context_length : null,
        costClassHint: this.inferCostHint(item),
      }));
  }

  protected inferCostHint(_item: Record<string, unknown>): 'free' | 'paid' | 'unknown' {
    return 'unknown';
  }

  createStreamTranslator(
    requestedPublicModel: string,
    completionId: string,
    includeUsage: boolean,
    hooks?: StreamTranslationHooks,
  ): TransformStream<Uint8Array, Uint8Array> {
    return createOpenAISseTranslator(requestedPublicModel, completionId, includeUsage, hooks);
  }
}
