import type { AdapterType, AuthType } from '../types';

export interface NormalizedChatRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stream: boolean;
  includeUsage: boolean;
  user?: string;
}

export interface AdapterExecutionContext {
  provider: {
    id: string;
    name: string;
    baseUrl: string;
    authType: AuthType;
    authHeaderName?: string | null;
    requestPath?: string | null;
    extraHeaders: Record<string, string>;
    timeoutMs: number;
  };
  credential: { plaintextSecret: string };
  requestId: string;
  modelMetadata?: Record<string, unknown>;
}

export interface ProviderCall {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: unknown;
}

export interface UsageReport {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  source: 'provider_reported' | 'unavailable';
}

export interface NormalizedChoice {
  index: number;
  role: 'assistant';
  content: string;
  finishReason: string | null;
}

export interface NormalizedChatResult {
  id: string;
  upstreamModel: string;
  created: number;
  choices: NormalizedChoice[];
  usage: UsageReport | null;
  providerRequestId?: string;
  quotaSnapshots?: ExtractedQuotaSnapshot[];
}

export interface NormalizedProviderError {
  httpStatus: number;
  providerStatus?: number;
  providerCode?: string;
  messageSafe: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  credentialInvalid?: boolean;
}

export interface ExtractedQuotaSnapshot {
  metric: 'requests' | 'tokens';
  period: 'minute' | 'day' | 'month' | 'unknown';
  limitValue: number | null;
  remainingValue: number | null;
  resetAt: number | null;
  source: 'provider_header' | 'provider_api';
}

export type AdapterTestOutcome =
  | 'ok'
  | 'unsupported'
  | 'auth_failed'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'timeout'
  | 'network_error'
  | 'redirect'
  | 'error';

export interface AdapterTestResult {
  ok: boolean;
  supported?: boolean;
  outcome?: AdapterTestOutcome;
  providerStatus?: number;
  providerCode?: string;
  retryAfterSeconds?: number;
  credentialInvalid?: boolean;
  latencyMs: number;
  messageSafe: string;
  quotaSnapshots?: ExtractedQuotaSnapshot[];
}

export interface RemoteModel {
  id: string;
  displayName?: string;
  contextLength?: number | null;
  costClassHint?: 'free' | 'paid' | 'unknown';
}

export interface AdapterCapabilities {
  textChat: boolean;
  streaming: boolean;
  params: Record<string, boolean>;
  roles: Record<'system' | 'user' | 'assistant', boolean>;
}

export interface StreamTranslationHooks {
  onUsage?: (usage: UsageReport) => void;
  onTextChunk?: (text: string) => void;
  onError?: (messageSafe: string) => Uint8Array | void;
}

export interface ProviderAdapter {
  readonly type: AdapterType;
  readonly providerKey: string;
  readonly capabilities: AdapterCapabilities;
  buildChatCall(ctx: AdapterExecutionContext, req: NormalizedChatRequest): ProviderCall;
  parseChatResult(
    ctx: AdapterExecutionContext,
    status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedChatResult;
  classifyError(
    ctx: AdapterExecutionContext,
    status: number,
    headers: Headers,
    bodyText: string,
  ): NormalizedProviderError;
  testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult>;
  listRemoteModels?(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<RemoteModel[]>;
  createStreamTranslator?(
    requestedPublicModel: string,
    completionId: string,
    includeUsage: boolean,
    hooks?: StreamTranslationHooks,
  ): TransformStream<Uint8Array, Uint8Array>;
}
