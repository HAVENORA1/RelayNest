import type {
  AdapterExecutionContext,
  AdapterTestOutcome,
  AdapterTestResult,
  NormalizedProviderError,
} from './adapter.interface';
import { redactString } from '../utils/redact';
import { parseRetryAfterSeconds } from '../utils/time';

export function buildAuthHeaders(ctx: AdapterExecutionContext): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...ctx.provider.extraHeaders,
  };
  const secret = ctx.credential.plaintextSecret;
  if (ctx.provider.authType === 'bearer') {
    headers['authorization'] = `Bearer ${secret}`;
  } else if (ctx.provider.authType === 'x_goog_api_key') {
    headers['x-goog-api-key'] = secret;
  } else if (ctx.provider.authType === 'custom_header') {
    const headerName = ctx.provider.authHeaderName?.trim() || 'x-api-key';
    headers[headerName] = secret;
  }
  return headers;
}

export function joinProviderUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export function safeErrorMessage(rawText: string, fallback: string): string {
  if (!rawText) return fallback;
  const redacted = redactString(rawText).replace(/\s+/g, ' ').trim();
  if (!redacted) return fallback;
  return redacted.length > 180 ? `${redacted.slice(0, 177)}...` : redacted;
}

export function extractJsonErrorCode(bodyText: string): { code?: string; status?: string; message?: string } {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : parsed;
    const code =
      typeof errObj.code === 'string'
        ? errObj.code
        : typeof errObj.code === 'number'
          ? String(errObj.code)
          : undefined;
    const status = typeof errObj.status === 'string' ? errObj.status : undefined;
    const message = typeof errObj.message === 'string' ? errObj.message : undefined;
    return { code, status, message };
  } catch {
    return {};
  }
}

export function classifyStandardHttpError(
  status: number,
  headers: Headers,
  bodyText: string,
): NormalizedProviderError {
  const info = extractJsonErrorCode(bodyText);
  const retryAfter = parseRetryAfterSeconds(headers.get('retry-after'));

  if (status === 429) {
    return {
      httpStatus: 502,
      providerStatus: status,
      providerCode: info.code ?? info.status ?? 'rate_limited',
      messageSafe: 'Upstream provider rate limited the request.',
      retryable: true,
      retryAfterSeconds: retryAfter,
    };
  }

  if (status === 401 || status === 403) {
    return {
      httpStatus: 502,
      providerStatus: status,
      providerCode: info.code ?? info.status ?? 'provider_auth_error',
      messageSafe: 'Upstream provider rejected the configured credential.',
      retryable: true,
      credentialInvalid: true,
    };
  }

  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529 || status >= 500) {
    return {
      httpStatus: status === 504 ? 504 : 502,
      providerStatus: status,
      providerCode: info.code ?? info.status ?? `http_${status}`,
      messageSafe: 'Upstream provider is temporarily unavailable.',
      retryable: true,
      retryAfterSeconds: retryAfter,
    };
  }

  return {
    httpStatus: 502,
    providerStatus: status,
    providerCode: info.code ?? info.status ?? `http_${status}`,
    messageSafe: info.message
      ? `Upstream provider rejected the request: ${safeErrorMessage(info.message, 'client error')}`
      : `Upstream provider rejected the request (HTTP ${status}).`,
    retryable: false,
  };
}

export function mapClassifiedErrorToTestOutcome(err: NormalizedProviderError): AdapterTestOutcome {
  if (err.credentialInvalid || err.providerStatus === 401 || err.providerStatus === 403) {
    return 'auth_failed';
  }
  if (
    err.providerStatus === 429 ||
    err.providerCode === 'rate_limited' ||
    err.providerCode === 'RESOURCE_EXHAUSTED'
  ) {
    return 'rate_limited';
  }
  if (
    err.providerStatus === 504 ||
    err.providerStatus === 408 ||
    err.providerCode === 'DEADLINE_EXCEEDED'
  ) {
    return 'timeout';
  }
  if (
    (err.providerStatus !== undefined && err.providerStatus >= 500) ||
    err.providerCode === 'UNAVAILABLE'
  ) {
    return 'upstream_unavailable';
  }
  return 'error';
}

export function classifyTestConnectionException(err: unknown, latencyMs: number): AdapterTestResult {
  const errName = err instanceof Error ? err.name : '';
  const errMsg = err instanceof Error ? err.message : '';
  const isTimeout =
    errName === 'TimeoutError' ||
    errName === 'AbortError' ||
    /\b(timed?\s*out|aborted due to timeout)\b/i.test(errMsg);

  if (isTimeout) {
    return {
      ok: false,
      supported: true,
      outcome: 'timeout',
      latencyMs,
      messageSafe: 'Connection test timed out waiting for upstream provider.',
    };
  }

  return {
    ok: false,
    supported: true,
    outcome: 'network_error',
    latencyMs,
    messageSafe: errMsg
      ? safeErrorMessage(errMsg, 'Network error while contacting upstream provider.')
      : 'Network error while contacting upstream provider.',
  };
}

export async function executeHttpConnectionTest(params: {
  ctx: AdapterExecutionContext;
  path: string;
  redirectMessage: string;
  signal?: AbortSignal;
  classifyError: (status: number, headers: Headers, bodyText: string) => NormalizedProviderError;
  onSuccess: (res: Response, bodyText: string, latencyMs: number) => AdapterTestResult;
}): Promise<AdapterTestResult> {
  const start = Date.now();
  const url = joinProviderUrl(params.ctx.provider.baseUrl, params.path);
  const headers = buildAuthHeaders(params.ctx);
  delete headers['content-type'];

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: params.signal ?? AbortSignal.timeout(params.ctx.provider.timeoutMs),
    });
  } catch (err) {
    return classifyTestConnectionException(err, Date.now() - start);
  }

  const latencyMs = Date.now() - start;
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      supported: true,
      outcome: 'redirect',
      providerStatus: res.status,
      latencyMs,
      messageSafe: params.redirectMessage,
    };
  }

  const text = await res.text();
  if (!res.ok) {
    const classified = params.classifyError(res.status, res.headers, text);
    return {
      ok: false,
      supported: true,
      outcome: mapClassifiedErrorToTestOutcome(classified),
      providerStatus: classified.providerStatus ?? res.status,
      providerCode: classified.providerCode,
      retryAfterSeconds: classified.retryAfterSeconds,
      credentialInvalid: classified.credentialInvalid,
      latencyMs,
      messageSafe: classified.messageSafe,
    };
  }

  return params.onSuccess(res, text, latencyMs);
}
