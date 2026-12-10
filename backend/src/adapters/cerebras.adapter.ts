import type { ExtractedQuotaSnapshot } from './adapter.interface';
import { OpenAICompatibleAdapter } from './openai-compatible.adapter';

export class CerebrasAdapter extends OpenAICompatibleAdapter {
  override readonly providerKey = 'cerebras';

  protected override extractQuotaSnapshots(headers: Headers): ExtractedQuotaSnapshot[] {
    const snapshots: ExtractedQuotaSnapshot[] = [];
    const reqLimit = headers.get('x-ratelimit-limit-requests-day') ?? headers.get('x-ratelimit-limit-requests');
    const reqRem =
      headers.get('x-ratelimit-remaining-requests-day') ?? headers.get('x-ratelimit-remaining-requests');
    const resetSec =
      headers.get('x-ratelimit-reset-requests-day') ?? headers.get('x-ratelimit-reset-requests');

    if (reqLimit !== null || reqRem !== null) {
      const resetNum = resetSec && /^\d+(\.\d+)?$/.test(resetSec.trim()) ? Number(resetSec.trim()) : null;
      snapshots.push({
        metric: 'requests',
        period: headers.has('x-ratelimit-limit-requests-day') ? 'day' : 'unknown',
        limitValue: reqLimit !== null && Number.isFinite(Number(reqLimit)) ? Number(reqLimit) : null,
        remainingValue: reqRem !== null && Number.isFinite(Number(reqRem)) ? Number(reqRem) : null,
        resetAt: resetNum !== null ? Date.now() + Math.ceil(resetNum) * 1000 : null,
        source: 'provider_header',
      });
    }

    const tokLimit = headers.get('x-ratelimit-limit-tokens-minute') ?? headers.get('x-ratelimit-limit-tokens');
    const tokRem =
      headers.get('x-ratelimit-remaining-tokens-minute') ?? headers.get('x-ratelimit-remaining-tokens');
    if (tokLimit !== null || tokRem !== null) {
      snapshots.push({
        metric: 'tokens',
        period: headers.has('x-ratelimit-limit-tokens-minute') ? 'minute' : 'unknown',
        limitValue: tokLimit !== null && Number.isFinite(Number(tokLimit)) ? Number(tokLimit) : null,
        remainingValue: tokRem !== null && Number.isFinite(Number(tokRem)) ? Number(tokRem) : null,
        resetAt: null,
        source: 'provider_header',
      });
    }

    return snapshots;
  }
}
