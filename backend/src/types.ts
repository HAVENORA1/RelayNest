import type { WriteBudgetReservationHandle } from './services/write-budget.service';
import type { SettingsService } from './services/settings.service';
import type { RoutingPolicyRow } from './repositories/routing.repository';
import type { TrackedD1Database } from './utils/tracked-d1';

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  KV?: KVNamespace;
  CREDENTIAL_ENCRYPTION_KEY: string;
  CREDENTIAL_ENCRYPTION_KEY_V2?: string;
  CREDENTIAL_ENCRYPTION_ACTIVE_VERSION?: string;
  OWNER_ADMIN_TOKEN_HASH: string;
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  ENVIRONMENT?: string;
  PUBLIC_BASE_URL?: string;
  RATE_LIMITER?: RateLimitBinding;
}

export interface GatewayClientContext {
  id: string;
  label: string;
  rateLimitPerMin: number | null;
}

export interface AppVariables {
  requestId: string;
  requestStartMs: number;
  client?: GatewayClientContext;
  isAdmin?: boolean;
  trackedDb?: TrackedD1Database;
  writeReservation?: WriteBudgetReservationHandle;
  sharedSettings?: SettingsService;
  preloadedPolicy?: RoutingPolicyRow;
  rateLimitInfo?: {
    limit: number;
    remaining: number;
    resetSeconds: number;
  };
}

export type MetricStatus =
  | 'live'
  | 'cloudflare_reported'
  | 'locally_observed'
  | 'estimated'
  | 'unavailable'
  | 'stale'
  | 'temporary';

export type MetricSource =
  | 'provider_api'
  | 'provider_header'
  | 'cloudflare_api'
  | 'local_d1_observed'
  | 'local_memory_observed'
  | 'config';

export interface MetricEnvelope<T = number | null> {
  value: T;
  unit?: string;
  source: MetricSource;
  status: MetricStatus;
  coverage?: string;
  observed_at: number | null;
  period?: string;
  reset_at?: number | null;
  stale?: boolean;
  note?: string;
}

export type AdapterType = 'openai_compatible' | 'gemini' | 'generic_http';
export type AuthType = 'bearer' | 'x_goog_api_key' | 'custom_header';
export type CostClass = 'free' | 'paid' | 'unknown';
export type HealthStatus = 'healthy' | 'degraded' | 'cooldown' | 'invalid' | 'unknown';
export type EligibilityMode = 'all_accounts' | 'selected_accounts';
export type AccountAvailability =
  | 'usable'
  | 'no_credentials'
  | 'all_credentials_disabled'
  | 'all_credentials_invalid'
  | 'cooldown'
  | 'disabled';
export type SelectionStrategy =
  | 'priority'
  | 'round_robin'
  | 'least_recently_used'
  | 'least_observed_usage';

export interface ModelCapabilities {
  text_chat: boolean;
  streaming: boolean;
  params: Record<string, boolean>;
  roles?: Record<'system' | 'user' | 'assistant', boolean>;
  source?: string;
  verified?: boolean;
}

export interface GroupRequiredCapabilities {
  text_chat: boolean;
  streaming?: boolean;
  params?: Record<string, boolean>;
  roles?: Partial<Record<'system' | 'user' | 'assistant', boolean>>;
}
