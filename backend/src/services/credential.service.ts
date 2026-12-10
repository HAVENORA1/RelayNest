import type { Env, HealthStatus } from '../types';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { AlertsService } from './alerts.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import { resolveAdapter } from '../adapters';
import { RelayNestError } from '../utils/errors';
import { validateProviderUrl } from '../utils/ssrf';
import { nowMs } from '../utils/time';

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
    latency_ms: number;
    message: string;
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

    const secret = await this.encryptionService.decryptCredential(
      cred.encrypted_secret,
      provider.id,
      cred.id,
    );
    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = JSON.parse(provider.extra_headers_json) as Record<string, string>;
    } catch {
      extraHeaders = {};
    }

    let result;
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
      result = {
        ok: false,
        latencyMs: 0,
        messageSafe: err instanceof Error ? err.message : 'Credential test failed.',
      };
    }

    const now = nowMs();
    await this.credentialsRepo.updateHealth(cred.id, {
      health_status: result.ok ? 'healthy' : 'invalid',
      cooldown_until: result.ok ? null : cred.cooldown_until,
      consecutive_failures: result.ok ? 0 : cred.consecutive_failures + 1,
      last_error_code: result.ok ? null : 'test_failed',
      last_tested_at: now,
      updated_at: now,
    });

    if (result.quotaSnapshots && result.quotaSnapshots.length > 0) {
      await this.quotaService.saveSnapshots(provider.id, cred.id, result.quotaSnapshots);
    }

    if (!result.ok) {
      await this.alertsService.raiseDeduped({
        type: 'credential_invalid',
        severity: 'critical',
        title: `Credential test failed: ${cred.label}`,
        detail: result.messageSafe,
        resourceType: 'credential',
        resourceId: cred.id,
      });
    }

    const updated = await this.credentialsRepo.findById(id);
    return {
      ok: result.ok,
      latency_ms: result.latencyMs,
      message: result.messageSafe,
      credential: toMaskedCredentialDto(updated!),
    };
  }
}
