import { RelayNestError } from './errors';
import { validateAllowlistPattern } from './public-suffix';

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const INT_OR_HEX_HOST_RE = /^(0x[0-9a-f]+|\d+)$/i;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];

const BLOCKED_HEADER_NAMES = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'forwarded',
]);

export interface UrlValidationOptions {
  environment?: string;
  hostAllowlist?: string[];
}

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  if (IPV4_RE.test(hostname) || INT_OR_HEX_HOST_RE.test(hostname)) return true;
  // Catch octal/hex/shortened IPv4 forms such as 0x7f.0.0.1, 0177.0.0.1, 127.1
  const parts = hostname.split('.');
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every((p) => /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))
  ) {
    return true;
  }
  return false;
}

function matchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowlist.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (!p || validateAllowlistPattern(p) !== null) return false;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      return lower.endsWith(suffix) && lower.length > suffix.length;
    }
    return lower === p;
  });
}

/**
 * Validates outbound provider base URLs against SSRF vectors.
 *
 * Cloudflare Workers runtime limitation: standard `fetch()` does not expose
 * pre-connect DNS resolution or resolved socket IP addresses to Worker JS, so
 * DNS rebinding cannot be prevented at the application layer alone. Production
 * deployments should configure `security.provider_host_allowlist` as the
 * primary defense-in-depth control alongside HTTPS-only, port 443, and `redirect: 'manual'`.
 */
export function validateProviderUrl(rawUrl: string, options: UrlValidationOptions = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must be a valid URL.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  if (parsed.username || parsed.password) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must not contain embedded credentials.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('..') || isIpLiteral(host)) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must use a public hostname, not an IP literal.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  const isDevEnv = options.environment === 'development' || options.environment === 'test';
  const isDevLocalhost = isDevEnv && host === 'localhost';

  if (!isDevLocalhost && !host.includes('.')) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must use a fully qualified public domain name.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  if (parsed.protocol === 'http:') {
    if (!isDevLocalhost) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Provider base_url must use HTTPS in production.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'base_url',
      });
    }
  } else if (parsed.protocol !== 'https:') {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must use HTTPS.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  if (!isDevLocalhost && (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)))) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url hostname is not permitted.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  if (!isDevLocalhost && parsed.port !== '' && parsed.port !== '443') {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Provider base_url must use default HTTPS port 443.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'base_url',
    });
  }

  if (options.hostAllowlist && options.hostAllowlist.length > 0 && !isDevLocalhost) {
    if (!matchesAllowlist(host, options.hostAllowlist)) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Provider hostname is not in the configured allowlist.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'base_url',
      });
    }
  }

  return parsed;
}

export function validateExtraHeaders(headers: Record<string, string>): Record<string, string> {
  const entries = Object.entries(headers);
  if (entries.length > 20) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Too many custom headers (max 20).',
      type: 'invalid_request_error',
      retryable: false,
      param: 'extra_headers',
    });
  }

  const sanitized: Record<string, string> = {};
  for (const [name, value] of entries) {
    const trimmedName = name.trim();
    const lower = trimmedName.toLowerCase();
    if (!HEADER_NAME_RE.test(trimmedName) || trimmedName.length > 64) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Invalid header name: ${trimmedName}`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'extra_headers',
      });
    }
    if (BLOCKED_HEADER_NAMES.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Header "${trimmedName}" is blocked for security reasons.`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'extra_headers',
      });
    }
    if (/[\r\n]/.test(value) || value.length > 2048) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Header "${trimmedName}" contains an invalid value.`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'extra_headers',
      });
    }
    sanitized[trimmedName] = value;
  }
  return sanitized;
}
