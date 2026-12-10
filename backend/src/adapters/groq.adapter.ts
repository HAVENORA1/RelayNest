import type { ExtractedQuotaSnapshot, NormalizedProviderError } from './adapter.interface';
import { OpenAICompatibleAdapter } from './openai-compatible.adapter';
import { clampCooldownSeconds } from '../utils/time';

function parseGroqDurationSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i.exec(trimmed);
  if (!match || trimmed.length === 0) return undefined;
  const hours = Number(match[1] ?? 0);
  const mins = Number(match[2] ?? 0);
  const secs = Number(match[3] ?? 0);
  const ms = Number(match[4] ?? 0);
  const total = hours * 3600 + mins * 60 + secs + ms / 1000;
  return total > 0 ? clampCooldownSeconds(total) : undefined;
}

export class GroqAdapter extends OpenAICompatibleAdapter {
  override readonly providerKey = 'groq';

  protected override extractQuotaSnapshots(headers: Headers): ExtractedQuotaSnapshot[] {
    const snapshots: ExtractedQuotaSnapshot[] = [];
    const now = Date.now();

    const reqLimit = headers.get('x-ratelimit-limit-requests');
    const reqRem = headers.get('x-ratelimit-remaining-requests');
    const reqResetSec = parseGroqDurationSeconds(headers.get('x-ratelimit-reset-requests'));
    if (reqLimit !== null || reqRem !== null) {
      snapshots.push({
        metric: 'requests',
        period: 'day',
        limitValue: reqLimit !== null && Number.isFinite(Number(reqLimit)) ? Number(reqLimit) : null,
        remainingValue: reqRem !== null && Number.isFinite(Number(reqRem)) ? Number(reqRem) : null,
        resetAt: reqResetSec !== undefined ? now + reqResetSec * 1000 : null,
        source: 'provider_header',
      });
    }

    const tokLimit = headers.get('x-ratelimit-limit-tokens');
    const tokRem = headers.get('x-ratelimit-remaining-tokens');
    const tokResetSec = parseGroqDurationSeconds(headers.get('x-ratelimit-reset-tokens'));
    if (tokLimit !== null || tokRem !== null) {
      snapshots.push({
        metric: 'tokens',
        period: 'minute',
        limitValue: tokLimit !== null && Number.isFinite(Number(tokLimit)) ? Number(tokLimit) : null,
        remainingValue: tokRem !== null && Number.isFinite(Number(tokRem)) ? Number(tokRem) : null,
        resetAt: tokResetSec !== undefined ? now + tokResetSec * 1000 : null,
        source: 'provider_header',
      });
    }

    return snapshots;
  }

  override classifyError(
    ctx: Parameters<OpenAICompatibleAdapter['classifyError']>[0],
    status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedProviderError {
    const base = super.classifyError(ctx, status, headers, bodyText);
    if (status === 429 && base.retryAfterSeconds === undefined) {
      const resetFromHeader =
        parseGroqDurationSeconds(headers.get('x-ratelimit-reset-requests')) ??
        parseGroqDurationSeconds(headers.get('x-ratelimit-reset-tokens'));
      if (resetFromHeader !== undefined) {
        return { ...base, retryAfterSeconds: resetFromHeader };
      }
    }
    return base;
  }
}
