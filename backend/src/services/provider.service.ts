import type { AdapterType, AuthType, Env } from '../types';
import { ProvidersRepository, type ProviderRow } from '../repositories/providers.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import { SettingsService } from './settings.service';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { AlertsService } from './alerts.service';
import { QuotaService } from './quota.service';
import { invalidatePublicModelsCache } from './cache';
import type { AdapterTestOutcome, AdapterTestResult } from '../adapters/adapter.interface';
import { resolveAdapter } from '../adapters';
import { classifyTestConnectionException } from '../adapters/normalize';
import { RelayNestError } from '../utils/errors';
import { validateExtraHeaders, validateProviderUrl } from '../utils/ssrf';
import { nowMs } from '../utils/time';

export interface ProviderDto {
  id: string;
  name: string;
  base_url: string;
  adapter_type: AdapterType;
  auth_type: AuthType;
  auth_header_name: string | null;
  request_path: string | null;
  extra_headers: Record<string, string>;
  enabled: boolean;
  priority: number;
  timeout_ms: number;
  fallback_enabled: boolean;
  health_status: string;
  consecutive_failures: number;
  circuit_open_until: number | null;
  last_error_code: string | null;
  last_health_check_at: number | null;
  last_failure_at: number | null;
  created_at: number;
  updated_at: number;
}

export function toProviderDto(row: ProviderRow): ProviderDto {
  let extraHeaders: Record<string, string> = {};
  try {
    extraHeaders = JSON.parse(row.extra_headers_json) as Record<string, string>;
  } catch {
    extraHeaders = {};
  }
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    adapter_type: row.adapter_type,
    auth_type: row.auth_type,
    auth_header_name: row.auth_header_name,
    request_path: row.request_path,
    extra_headers: extraHeaders,
    enabled: row.enabled === 1,
    priority: row.priority,
    timeout_ms: row.timeout_ms,
    fallback_enabled: row.fallback_enabled === 1,
    health_status: row.health_status,
    consecutive_failures: row.consecutive_failures,
    circuit_open_until: row.circuit_open_until,
    last_error_code: row.last_error_code,
    last_health_check_at: row.last_health_check_at,
    last_failure_at: row.last_failure_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class ProviderService {
  constructor(
    private readonly providersRepo: ProvidersRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly settingsService: SettingsService,
    private readonly encryptionService: EncryptionService,
    private readonly auditService: AuditService,
    private readonly alertsService: AlertsService,
    private readonly quotaService: QuotaService,
    private readonly env: Env,
  ) {}

  async list(): Promise<ProviderDto[]> {
    const rows = await this.providersRepo.list();
    return rows.map(toProviderDto);
  }

  async getById(id: string): Promise<ProviderDto> {
    const row = await this.providersRepo.findById(id);
    if (!row) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    return toProviderDto(row);
  }

  async create(input: {
    name: string;
    base_url: string;
    adapter_type: AdapterType;
    auth_type: AuthType;
    auth_header_name?: string | null;
    request_path?: string | null;
    extra_headers?: Record<string, string>;
    enabled?: boolean;
    priority?: number;
    timeout_ms?: number;
    fallback_enabled?: boolean;
  }): Promise<ProviderDto> {
    const existing = await this.providersRepo.findByName(input.name);
    if (existing) {
      throw new RelayNestError({
        httpStatus: 409,
        code: 'conflict',
        message: `Provider named "${input.name}" already exists.`,
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
    const validatedUrl = validateProviderUrl(input.base_url, {
      environment: this.env.ENVIRONMENT,
      hostAllowlist,
    });
    const cleanHeaders = validateExtraHeaders(input.extra_headers ?? {});
    await this.enforceTimeoutAgainstPlatformCap(input.timeout_ms ?? 60_000);

    const now = nowMs();
    const id = `prv_${crypto.randomUUID()}`;
    await this.providersRepo.create({
      id,
      name: input.name,
      base_url: validatedUrl.toString().replace(/\/+$/, ''),
      adapter_type: input.adapter_type,
      auth_type: input.auth_type,
      auth_header_name: input.auth_header_name ?? null,
      request_path: input.request_path ?? null,
      extra_headers_json: JSON.stringify(cleanHeaders),
      enabled: (input.enabled ?? true) ? 1 : 0,
      priority: input.priority ?? 100,
      timeout_ms: input.timeout_ms ?? 60_000,
      fallback_enabled: (input.fallback_enabled ?? true) ? 1 : 0,
      health_status: 'unknown',
      created_at: now,
      updated_at: now,
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('provider.create', 'provider', id, {
      name: input.name,
      adapter_type: input.adapter_type,
      enabled: input.enabled ?? true,
    });

    return this.getById(id);
  }

  async update(
    id: string,
    input: Partial<{
      name: string;
      base_url: string;
      adapter_type: AdapterType;
      auth_type: AuthType;
      auth_header_name: string | null;
      request_path: string | null;
      extra_headers: Record<string, string>;
      enabled: boolean;
      priority: number;
      timeout_ms: number;
      fallback_enabled: boolean;
    }>,
  ): Promise<ProviderDto> {
    const current = await this.providersRepo.findById(id);
    if (!current) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (input.name && input.name.toLowerCase() !== current.name.toLowerCase()) {
      const dup = await this.providersRepo.findByName(input.name);
      if (dup && dup.id !== id) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Provider named "${input.name}" already exists.`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
    }

    const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
    const nextUrl = input.base_url
      ? validateProviderUrl(input.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist })
          .toString()
          .replace(/\/+$/, '')
      : current.base_url;

    let currentHeaders: Record<string, string> = {};
    try {
      currentHeaders = JSON.parse(current.extra_headers_json) as Record<string, string>;
    } catch {
      currentHeaders = {};
    }
    const nextHeaders = input.extra_headers ? validateExtraHeaders(input.extra_headers) : currentHeaders;

    const nextAuthType = input.auth_type ?? current.auth_type;
    const nextAuthHeader =
      input.auth_header_name !== undefined ? input.auth_header_name : current.auth_header_name;
    if (nextAuthType === 'custom_header' && (!nextAuthHeader || nextAuthHeader.trim() === '')) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'auth_header_name is required when auth_type is custom_header.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'auth_header_name',
      });
    }

    const nextTimeout = input.timeout_ms ?? current.timeout_ms;
    await this.enforceTimeoutAgainstPlatformCap(nextTimeout);

    await this.providersRepo.update(id, {
      name: input.name ?? current.name,
      base_url: nextUrl,
      adapter_type: input.adapter_type ?? current.adapter_type,
      auth_type: nextAuthType,
      auth_header_name: nextAuthHeader,
      request_path: input.request_path !== undefined ? input.request_path : current.request_path,
      extra_headers_json: JSON.stringify(nextHeaders),
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled,
      priority: input.priority ?? current.priority,
      timeout_ms: nextTimeout,
      fallback_enabled:
        input.fallback_enabled !== undefined ? (input.fallback_enabled ? 1 : 0) : current.fallback_enabled,
      updated_at: nowMs(),
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('provider.update', 'provider', id, {
      enabled: input.enabled,
      priority: input.priority,
    });

    return this.getById(id);
  }

  async delete(id: string): Promise<void> {
    const existing = await this.providersRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await this.providersRepo.deleteWithChildren(id);
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('provider.delete', 'provider', id, { name: existing.name });
  }

  async resetHealth(id: string): Promise<ProviderDto> {
    const existing = await this.providersRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    await this.providersRepo.resetHealthManual(id, nowMs());
    await this.auditService.record('provider.reset_health', 'provider', id, {
      name: existing.name,
      previous_health_status: existing.health_status,
      previous_consecutive_failures: existing.consecutive_failures,
      had_open_circuit: existing.circuit_open_until !== null,
    });

    const updated = await this.providersRepo.findById(id);
    return toProviderDto(updated!);
  }

  async testConnection(id: string, requestId: string): Promise<{
    ok: boolean;
    supported: boolean;
    outcome: AdapterTestOutcome;
    latency_ms: number;
    message: string;
    credential_id?: string;
  }> {
    const provider = await this.providersRepo.findById(id);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
    validateProviderUrl(provider.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist });

    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
    if (provider.adapter_type === 'generic_http') {
      const unsupported = await adapter.testConnection({
        provider: {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.base_url,
          authType: provider.auth_type,
          authHeaderName: provider.auth_header_name,
          requestPath: provider.request_path,
          extraHeaders: {},
          timeoutMs: provider.timeout_ms,
        },
        credential: { plaintextSecret: '' },
        requestId,
      });
      return {
        ok: false,
        supported: false,
        outcome: unsupported.outcome ?? 'unsupported',
        latency_ms: 0,
        message: unsupported.messageSafe,
      };
    }

    const creds = await this.credentialsRepo.listByProvider(id);
    const activeCred = creds.find((c) => c.enabled === 1) ?? creds[0];
    if (!activeCred) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Provider has no configured credential to test.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const secret = await this.encryptionService.decryptCredential(
      activeCred.encrypted_secret,
      provider.id,
      activeCred.id,
    );
    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = JSON.parse(provider.extra_headers_json) as Record<string, string>;
    } catch {
      extraHeaders = {};
    }

    let result: AdapterTestResult;
    try {
      result = await adapter.testConnection({
        provider: {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.base_url,
          authType: provider.auth_type,
          authHeaderName: provider.auth_header_name,
          requestPath: provider.request_path,
          extraHeaders,
          timeoutMs: provider.timeout_ms,
        },
        credential: { plaintextSecret: secret },
        requestId,
      });
    } catch (err) {
      result = classifyTestConnectionException(err, 0);
    }

    if (result.supported === false || result.outcome === 'unsupported') {
      return {
        ok: false,
        supported: false,
        outcome: 'unsupported',
        latency_ms: result.latencyMs,
        message: result.messageSafe,
        credential_id: activeCred.id,
      };
    }

    const outcome: AdapterTestOutcome = result.outcome ?? (result.ok ? 'ok' : 'error');
    const now = nowMs();
    await this.providersRepo.updateHealth(provider.id, {
      health_status: result.ok ? 'healthy' : 'degraded',
      consecutive_failures: result.ok ? 0 : provider.consecutive_failures + 1,
      circuit_open_until: result.ok ? null : provider.circuit_open_until,
      last_error_code: result.ok
        ? null
        : outcome === 'timeout'
          ? 'provider_timeout'
          : (result.providerCode ?? outcome ?? 'test_failed'),
      last_health_check_at: now,
      updated_at: now,
    });

    if (result.quotaSnapshots && result.quotaSnapshots.length > 0) {
      await this.quotaService.saveSnapshots(provider.id, activeCred.id, result.quotaSnapshots);
    }

    if (!result.ok) {
      await this.alertsService.raiseDeduped({
        type: 'provider_unavailable',
        severity: 'warning',
        title: `Provider test failed for ${provider.name}`,
        detail: result.messageSafe,
        resourceType: 'provider',
        resourceId: provider.id,
      });
    }

    return {
      ok: result.ok,
      supported: true,
      outcome,
      latency_ms: result.latencyMs,
      message: result.messageSafe,
      credential_id: activeCred.id,
    };
  }

  async listRemoteModels(id: string, requestId: string) {
    const provider = await this.providersRepo.findById(id);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
    validateProviderUrl(provider.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist });

    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
    if (!adapter.listRemoteModels) {
      return { supported: false, models: [] };
    }

    const creds = await this.credentialsRepo.listByProvider(id);
    const activeCred = creds.find((c) => c.enabled === 1) ?? creds[0];
    if (!activeCred) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Provider has no credential configured for remote model discovery.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const secret = await this.encryptionService.decryptCredential(
      activeCred.encrypted_secret,
      provider.id,
      activeCred.id,
    );

    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = JSON.parse(provider.extra_headers_json) as Record<string, string>;
    } catch {
      extraHeaders = {};
    }

    try {
      const models = await adapter.listRemoteModels({
        provider: {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.base_url,
          authType: provider.auth_type,
          authHeaderName: provider.auth_header_name,
          requestPath: provider.request_path,
          extraHeaders,
          timeoutMs: provider.timeout_ms,
        },
        credential: { plaintextSecret: secret },
        requestId,
      });
      return { supported: true, models };
    } catch (err) {
      throw new RelayNestError({
        httpStatus: 502,
        code: 'provider_error',
        message: err instanceof Error ? err.message : 'Failed to list remote models.',
        type: 'api_error',
        retryable: true,
        provider: provider.name,
      });
    }
  }

  private async enforceTimeoutAgainstPlatformCap(timeoutMs: number): Promise<void> {
    const cap = await this.settingsService.getVerifiedPlatformRequestCapMs();
    if (cap !== null && timeoutMs > cap) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `timeout_ms (${timeoutMs}) exceeds verified platform cap (${cap}).`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'timeout_ms',
      });
    }
  }
}
