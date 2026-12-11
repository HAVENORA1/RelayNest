import type { Env, HealthStatus } from '../types';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { RoutingRepository } from '../repositories/routing.repository';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { AlertsService } from './alerts.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import type { AdapterTestOutcome, AdapterTestResult } from '../adapters/adapter.interface';
import { resolveAdapter } from '../adapters';
import { classifyTestConnectionException } from '../adapters/normalize';
import { RelayNestError } from '../utils/errors';
import { validateProviderUrl } from '../utils/ssrf';
import { clampCooldownSeconds, nowMs } from '../utils/time';

const MAX_BACKOFF_SECONDS = 86_400;

export interface MaskedCredentialDto {
  id: string;
  provider_id: string;
  label: string;
  key_fingerprint: string;
  encryption_key_version: number;
  enabled: boolean;
  health_status: HealthStatus;
  cooldown_until: number | null;
  consecutive_failures: number;
  last_used_at: number | null;
  last_error_code: string | null;
  last_tested_at: number | null;
  created_at: number;
  updated_at: number;
}

export function toMaskedCredentialDto(row: CredentialRow): MaskedCredentialDto {
  return {
    id: row.id,
    provider_id: row.provider_id,
    label: row.label,
    key_fingerprint: row.key_fingerprint,
    encryption_key_version: row.encryption_key_version,
    enabled: row.enabled === 1,
    health_status: row.health_status,
    cooldown_until: row.cooldown_until,
    consecutive_failures: row.consecutive_failures,
    last_used_at: row.last_used_at,
    last_error_code: row.last_error_code,
    last_tested_at: row.last_tested_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class CredentialService {
  constructor(
    private readonly credentialsRepo: CredentialsRepository,
    private readonly providersRepo: ProvidersRepository,
    private readonly encryptionService: EncryptionService,
    private readonly auditService: AuditService,
    private readonly alertsService: AlertsService,
    private readonly quotaService: QuotaService,
    private readonly settingsService: SettingsService,
    private readonly env: Env,
    private readonly routingRepo?: RoutingRepository,
  ) {}

  async listByProvider(providerId: string): Promise<MaskedCredentialDto[]> {
    const provider = await this.providersRepo.findById(providerId);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const rows = await this.credentialsRepo.listByProvider(providerId);
    return rows.map(toMaskedCredentialDto);
  }

  async add(
    providerId: string,
    input: { label: string; secret: string; enabled?: boolean },
  ): Promise<MaskedCredentialDto> {
    const provider = await this.providersRepo.findById(providerId);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const id = `crd_${crypto.randomUUID()}`;
    const { ciphertext, keyVersion, fingerprint } = await this.encryptionService.encryptCredential(
      input.secret,
      providerId,
      id,
    );
    const now = nowMs();

    await this.credentialsRepo.create({
      id,
      provider_id: providerId,
      label: input.label,
      encrypted_secret: ciphertext,
      encryption_key_version: keyVersion,
      key_fingerprint: fingerprint,
      enabled: (input.enabled ?? true) ? 1 : 0,
      health_status: 'unknown',
      created_at: now,
      updated_at: now,
    });

    await this.auditService.record('credential.create', 'credential', id, {
      provider_id: providerId,
      label: input.label,
      key_fingerprint: fingerprint,
    });

    const saved = await this.credentialsRepo.findById(id);
    return toMaskedCredentialDto(saved!);
  }

  async update(
    id: string,
    input: { label?: string; enabled?: boolean; reset_health?: boolean },
  ): Promise<MaskedCredentialDto> {
    const existing = await this.credentialsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Credential not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    await this.credentialsRepo.updateMetadata(id, {
      label: input.label,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : undefined,
      health_status: input.reset_health ? 'unknown' : undefined,
      cooldown_until: input.reset_health ? null : undefined,
      updated_at: nowMs(),
    });

    await this.auditService.record('credential.update', 'credential', id, {
      label: input.label,
      enabled: input.enabled,
      reset_health: input.reset_health,
    });

    const updated = await this.credentialsRepo.findById(id);
    return toMaskedCredentialDto(updated!);
  }

  async delete(id: string): Promise<void> {
    const existing = await this.credentialsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Credential not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await this.credentialsRepo.delete(id);
    await this.auditService.record('credential.delete', 'credential', id, {
      provider_id: existing.provider_id,
      label: existing.label,
    });
  }

  async testCredential(id: string, requestId: string): Promise<{
    ok: boolean;
    supported: boolean;
    outcome: AdapterTestOutcome;
    latency_ms: number;
    message: string;
    provider_status?: number;
    retry_after_seconds?: number;
    credential: MaskedCredentialDto;
  }> {
    const cred = await this.credentialsRepo.findById(id);
    if (!cred) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Credential not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const provider = await this.providersRepo.findById(cred.provider_id);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Parent provider not found.',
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
        credential: toMaskedCredentialDto(cred),
      };
    }

    const secret = await this.encryptionService.decryptCredential(
      cred.encrypted_secret,
      provider.id,
      cred.id,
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
        credential: toMaskedCredentialDto(cred),
      };
    }

    const outcome: AdapterTestOutcome = result.outcome ?? (result.ok ? 'ok' : 'error');
    const now = nowMs();
    const appliedRetryAfter = await this.applyTestHealthOutcome(
      cred,
      provider.name,
      result,
      outcome,
      now,
    );

    if (result.quotaSnapshots && result.quotaSnapshots.length > 0) {
      await this.quotaService.saveSnapshots(provider.id, cred.id, result.quotaSnapshots);
    }

    const updated = await this.credentialsRepo.findById(id);
    return {
      ok: result.ok,
      supported: true,
      outcome,
      latency_ms: result.latencyMs,
      message: result.messageSafe,
      ...(result.providerStatus !== undefined ? { provider_status: result.providerStatus } : {}),
      ...(appliedRetryAfter !== undefined ? { retry_after_seconds: appliedRetryAfter } : {}),
      credential: toMaskedCredentialDto(updated!),
    };
  }

  private async applyTestHealthOutcome(
    cred: CredentialRow,
    providerName: string,
    result: AdapterTestResult,
    outcome: AdapterTestOutcome,
    now: number,
  ): Promise<number | undefined> {
    if (result.ok) {
      await this.credentialsRepo.updateHealth(cred.id, {
        health_status: 'healthy',
        cooldown_until: null,
        consecutive_failures: 0,
        last_error_code: null,
        last_tested_at: now,
        updated_at: now,
      });
      return undefined;
    }

    const nextFailures = cred.consecutive_failures + 1;
    if (outcome === 'auth_failed' || result.credentialInvalid) {
      await this.credentialsRepo.updateHealth(cred.id, {
        health_status: 'invalid',
        cooldown_until: cred.cooldown_until,
        consecutive_failures: nextFailures,
        last_error_code: result.providerCode ?? 'provider_auth_error',
        last_tested_at: now,
        updated_at: now,
      });
      await this.alertsService.raiseDeduped({
        type: 'credential_invalid',
        severity: 'critical',
        title: `Credential rejected by ${providerName}`,
        detail: `Credential "${cred.label}": ${result.messageSafe}`,
        resourceType: 'credential',
        resourceId: cred.id,
      });
      return undefined;
    }

    if (outcome === 'rate_limited') {
      const policy = await this.routingRepo?.getActivePolicy().catch(() => null);
      const baseCooldownSec = policy?.cooldown_seconds ?? 60;
      const cooldownSec =
        result.retryAfterSeconds !== undefined
          ? clampCooldownSeconds(result.retryAfterSeconds)
          : Math.min(
              MAX_BACKOFF_SECONDS,
              clampCooldownSeconds(baseCooldownSec * Math.min(8, 2 ** Math.max(0, nextFailures - 1))),
            );
      await this.credentialsRepo.updateHealth(cred.id, {
        health_status: cred.health_status === 'invalid' ? 'invalid' : 'cooldown',
        cooldown_until: now + cooldownSec * 1000,
        consecutive_failures: nextFailures,
        last_error_code: 'rate_limited',
        last_tested_at: now,
        updated_at: now,
      });
      await this.alertsService.raiseDeduped({
        type: 'provider_rate_limited',
        severity: 'warning',
        title: `${providerName} credential cooling down`,
        detail: `Credential "${cred.label}" rate-limited for ${cooldownSec}s during connection test.`,
        resourceType: 'credential',
        resourceId: cred.id,
      });
      return cooldownSec;
    }

    const transientErrorCode =
      outcome === 'timeout'
        ? 'provider_timeout'
        : outcome === 'network_error'
          ? 'network_error'
          : outcome === 'redirect'
            ? 'unexpected_redirect'
            : result.providerCode ??
              (result.providerStatus !== undefined ? `http_${result.providerStatus}` : 'test_failed');

    await this.credentialsRepo.updateHealth(cred.id, {
      health_status: cred.health_status === 'invalid' ? 'invalid' : 'degraded',
      cooldown_until: cred.cooldown_until,
      consecutive_failures: nextFailures,
      last_error_code: transientErrorCode,
      last_tested_at: now,
      updated_at: now,
    });
    return undefined;
  }
}
