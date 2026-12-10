import type {
  AdapterExecutionContext,
  AdapterTestResult,
  ExtractedQuotaSnapshot,
} from './adapter.interface';
import { OpenAICompatibleAdapter } from './openai-compatible.adapter';
import { buildAuthHeaders, joinProviderUrl } from './normalize';

export class OpenRouterAdapter extends OpenAICompatibleAdapter {
  override readonly providerKey = 'openrouter';

  protected override extractQuotaSnapshots(headers: Headers): ExtractedQuotaSnapshot[] {
    const limit = headers.get('x-ratelimit-limit');
    const remaining = headers.get('x-ratelimit-remaining');
    const reset = headers.get('x-ratelimit-reset');
    if (limit === null && remaining === null) return [];

    const parsedReset = reset && /^\d+$/.test(reset.trim()) ? Number(reset.trim()) : null;
    const resetAt =
      parsedReset !== null ? (parsedReset > 10_000_000_000 ? parsedReset : parsedReset * 1000) : null;

    return [
      {
        metric: 'requests',
        period: 'unknown',
        limitValue: limit !== null && Number.isFinite(Number(limit)) ? Number(limit) : null,
        remainingValue: remaining !== null && Number.isFinite(Number(remaining)) ? Number(remaining) : null,
        resetAt,
        source: 'provider_header',
      },
    ];
  }

  override async testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult> {
    const start = Date.now();
    const url = joinProviderUrl(ctx.provider.baseUrl, '/key');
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
      return { ok: false, latencyMs, messageSafe: 'OpenRouter returned an unexpected redirect.' };
    }
    const text = await res.text();
    if (!res.ok) {
      const classified = this.classifyError(ctx, res.status, res.headers, text);
      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
    }

    const quotaSnapshots: ExtractedQuotaSnapshot[] = [...this.extractQuotaSnapshots(res.headers)];
    try {
      const parsed = JSON.parse(text) as { data?: Record<string, unknown> };
      const data = parsed.data;
      if (data && typeof data === 'object') {
        const limitVal = typeof data.limit === 'number' ? data.limit : null;
        const remainingVal = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
        if (limitVal !== null || remainingVal !== null) {
          quotaSnapshots.push({
            metric: 'requests',
            period: 'unknown',
            limitValue: limitVal,
            remainingValue: remainingVal,
            resetAt: null,
            source: 'provider_api',
          });
        }
      }
    } catch {
      // Non-JSON /key response still confirms connectivity if 2xx
    }

    return {
      ok: true,
      latencyMs,
      messageSafe: `Connected to OpenRouter (${res.status})`,
      quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
    };
  }

  protected override inferCostHint(item: Record<string, unknown>): 'free' | 'paid' | 'unknown' {
    const pricing = item.pricing as Record<string, unknown> | undefined;
    if (pricing && typeof pricing === 'object') {
      const prompt = Number(pricing.prompt);
      const completion = Number(pricing.completion);
      if (Number.isFinite(prompt) && Number.isFinite(completion)) {
        return prompt === 0 && completion === 0 ? 'free' : 'paid';
      }
    }
    return 'unknown';
  }
}
