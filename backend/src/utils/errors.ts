export type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'rate_limit_error'
  | 'api_error';

export type ErrorCode =
  | 'invalid_request'
  | 'unsupported_parameter'
  | 'streaming_not_supported'
  | 'no_compatible_candidate'
  | 'content_not_supported'
  | 'auto_routing_disabled'
  | 'invalid_api_key'
  | 'unauthorized'
  | 'forbidden'
  | 'model_not_found'
  | 'not_found'
  | 'conflict'
  | 'account_provider_mismatch'
  | 'account_label_conflict'
  | 'payload_too_large'
  | 'validation_failed'
  | 'rate_limited'
  | 'provider_error'
  | 'provider_auth_error'
  | 'no_provider_available'
  | 'service_unavailable'
  | 'provider_timeout';

export interface ErrorEnvelopeOptions {
  httpStatus: number;
  code: ErrorCode;
  message: string;
  type: ErrorType;
  retryable: boolean;
  param?: string | null;
  retryAfterSeconds?: number;
  provider?: string;
  model?: string;
  missingFeatures?: string[];
  reason?: string;
  details?: Array<{ path: string; message: string }>;
}

/** Normalized RelayNest error carrying safe client-facing metadata. */
export class RelayNestError extends Error {
  readonly httpStatus: number;
  readonly code: ErrorCode;
  readonly type: ErrorType;
  readonly retryable: boolean;
  readonly param: string | null;
  readonly retryAfterSeconds?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly missingFeatures?: string[];
  readonly reason?: string;
  readonly details?: Array<{ path: string; message: string }>;

  constructor(opts: ErrorEnvelopeOptions) {
    super(opts.message);
    this.name = 'RelayNestError';
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.type = opts.type;
    this.retryable = opts.retryable;
    this.param = opts.param ?? null;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.provider = opts.provider;
    this.model = opts.model;
    this.missingFeatures = opts.missingFeatures;
    this.reason = opts.reason;
    this.details = opts.details;
  }
}

export function buildErrorBody(err: RelayNestError, requestId: string): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    code: err.code,
    message: err.message,
    type: err.type,
    param: err.param,
    retryable: err.retryable,
    request_id: requestId,
  };
  if (err.retryAfterSeconds !== undefined) {
    payload.retry_after_seconds = err.retryAfterSeconds;
  }
  if (err.provider !== undefined) {
    payload.provider = err.provider;
  }
  if (err.model !== undefined) {
    payload.model = err.model;
  }
  if (err.missingFeatures !== undefined) {
    payload.missing_features = err.missingFeatures;
  }
  if (err.reason !== undefined) {
    payload.reason = err.reason;
  }
  if (err.details !== undefined) {
    payload.details = err.details;
  }
  return { error: payload };
}
