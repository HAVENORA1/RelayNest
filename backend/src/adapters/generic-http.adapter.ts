import type {
  AdapterCapabilities,
  AdapterExecutionContext,
  AdapterTestResult,
  NormalizedChatRequest,
  NormalizedChatResult,
  NormalizedProviderError,
  ProviderAdapter,
  ProviderCall,
  UsageReport,
} from './adapter.interface';
import { buildAuthHeaders, classifyStandardHttpError, joinProviderUrl } from './normalize';

const MAX_PROVIDER_BODY_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

interface GenericHttpMapping {
  request: {
    path: string;
    body: Record<string, unknown>;
  };
  response: {
    text_path: string;
    finish_reason_path?: string;
    usage?: {
      input?: string;
      output?: string;
      total?: string;
    };
  };
  error?: {
    message_path?: string;
    code_path?: string;
  };
}

/** Safe dot/bracket property path evaluator; no code execution or prototype traversal. */
export function lookupPath(obj: unknown, expr: string): unknown {
  if (!expr) return undefined;
  const tokens: Array<string | number> = [];
  const tokenRe = /([^[.\]]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(expr)) !== null) {
    if (match[1] !== undefined) {
      if (FORBIDDEN_PATH_SEGMENTS.has(match[1])) return undefined;
      tokens.push(match[1]);
    } else if (match[2] !== undefined) {
      tokens.push(Number(match[2]));
    }
  }

  let cur: unknown = obj;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof tok === 'number') {
      if (!Array.isArray(cur) || tok < 0 || tok >= cur.length) return undefined;
      cur = cur[tok];
    } else {
      if (typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      const rec = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rec, tok)) return undefined;
      cur = rec[tok];
    }
  }
  return cur;
}

function resolveTemplate(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exact = /^\{\{([a-z_]+)\}\}$/.exec(value);
    if (exact) {
      const key = exact[1]!;
      return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : undefined;
    }
    return value.replace(/\{\{([a-z_]+)\}\}/g, (_m, k: string) => {
      const v = Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : undefined;
      if (v === undefined || v === null) return '';
      return typeof v === 'string' ? v : JSON.stringify(v);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplate(item, vars)).filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const resolved = resolveTemplate(v, vars);
      if (resolved !== undefined) {
        out[k] = resolved;
      }
    }
    return out;
  }
  return value;
}

export class GenericHttpAdapter implements ProviderAdapter {
  readonly type = 'generic_http' as const;
  readonly providerKey = 'generic_http';
  readonly capabilities: AdapterCapabilities = {
    textChat: true,
    streaming: false,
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

  private getMapping(ctx: AdapterExecutionContext): GenericHttpMapping {
    const mapping = ctx.modelMetadata?.generic_http as GenericHttpMapping | undefined;
    if (!mapping || !mapping.request || !mapping.response) {
      throw new Error('Model is missing validated generic_http mapping metadata.');
    }
    return mapping;
  }

  buildChatCall(ctx: AdapterExecutionContext, req: NormalizedChatRequest): ProviderCall {
    const mapping = this.getMapping(ctx);
    const lastUserMessage = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const systemPrompt = req.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter((c) => c.length > 0)
      .join('\n\n');

    const vars: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      prompt: req.messages.map((m) => `${m.role}: ${m.content}`).join('\n'),
      last_user_message: lastUserMessage,
      system_prompt: systemPrompt,
      max_tokens: req.maxTokens,
      temperature: req.temperature,
      top_p: req.topP,
      stop: req.stop,
      stream: false,
    };

    const path = mapping.request.path || ctx.provider.requestPath || '/v1/generate';
    const body = resolveTemplate(mapping.request.body, vars);

    return {
      url: joinProviderUrl(ctx.provider.baseUrl, path),
      method: 'POST',
      headers: buildAuthHeaders(ctx),
      body,
    };
  }

  parseChatResult(
    ctx: AdapterExecutionContext,
    _status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedChatResult {
    if (bodyText.length > MAX_PROVIDER_BODY_BYTES || bodyText.trim().length === 0) {
      throw new Error('Upstream generic_http returned an empty or oversized response.');
    }
    const mapping = this.getMapping(ctx);
    const parsed = JSON.parse(bodyText) as unknown;
    const text = lookupPath(parsed, mapping.response.text_path);
    if (typeof text !== 'string') {
      throw new Error('Upstream generic_http response did not match configured text_path.');
    }

    const finishRaw = mapping.response.finish_reason_path
      ? lookupPath(parsed, mapping.response.finish_reason_path)
      : 'stop';

    let usage: UsageReport | null = null;
    if (mapping.response.usage) {
      const rawIn = mapping.response.usage.input ? lookupPath(parsed, mapping.response.usage.input) : null;
      const rawOut = mapping.response.usage.output ? lookupPath(parsed, mapping.response.usage.output) : null;
      const rawTot = mapping.response.usage.total ? lookupPath(parsed, mapping.response.usage.total) : null;
      const inputTokens = typeof rawIn === 'number' ? rawIn : null;
      const outputTokens = typeof rawOut === 'number' ? rawOut : null;
      const totalTokens =
        typeof rawTot === 'number'
          ? rawTot
          : inputTokens !== null && outputTokens !== null
            ? inputTokens + outputTokens
            : null;
      if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
        usage = { inputTokens, outputTokens, totalTokens, source: 'provider_reported' };
      }
    }

    return {
      id: `gen_${crypto.randomUUID()}`,
      upstreamModel: '',
      created: Math.floor(Date.now() / 1000),
      choices: [
        {
          index: 0,
          role: 'assistant',
          content: text,
          finishReason: typeof finishRaw === 'string' ? finishRaw : 'stop',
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
    return classifyStandardHttpError(status, headers, bodyText);
  }

  async testConnection(ctx: AdapterExecutionContext): Promise<AdapterTestResult> {
    return {
      ok: false,
      supported: false,
      outcome: 'unsupported',
      latencyMs: 0,
      messageSafe: `Generic HTTP provider "${ctx.provider.name}" has no standardized test endpoint; test a configured model mapping instead.`,
    };
  }
}
