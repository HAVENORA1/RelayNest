import type { Env, HealthStatus } from '../types';
import { AccountsRepository } from '../repositories/accounts.repository';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { RoutingRepository } from '../repositories/routing.repository';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { AlertsService } from './alerts.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import { invalidatePublicModelsCache } from './cache';
import { executeConnectionTest, type ConnectionTestResult } from './connection-test';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface MaskedCredentialDto {
  id: string;
  provider_id: string;
  account_id: string;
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
    account_id: row.account_id,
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
    private readonly accountsRepo: AccountsRepository,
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

  async listByAccount(accountId: string): Promise<MaskedCredentialDto[]> {
    const account = await this.accountsRepo.findById(accountId);
    if (!account) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const rows = await this.credentialsRepo.listByAccount(accountId);
    return rows.map(toMaskedCredentialDto);
  }

  async addForAccount(
    accountId: string,
    input: { label: string; secret: string; enabled?: boolean },
  ): Promise<MaskedCredentialDto> {
    const account = await this.accountsRepo.findById(accountId);
    if (!account) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    return this.add(account.provider_id, {
      ...input,
      account_id: account.id,
    });
  }

  async add(
    providerId: string,
    input: { account_id?: string; label: string; secret: string; enabled?: boolean },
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

    let resolvedAccountId = input.account_id;
    if (resolvedAccountId) {
      const targetAccount = await this.accountsRepo.findById(resolvedAccountId);
      if (!targetAccount) {
        throw new RelayNestError({
          httpStatus: 404,
          code: 'not_found',
          message: 'Account not found.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (targetAccount.provider_id !== providerId) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'Target account belongs to a different provider.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'account_id',
        });
      }
    } else {
      // Backward compatibility for /providers/:id/credentials:
      // 0 accounts -> auto-create 'Default account'; 1 account -> bind silently; >=2 -> 422
      const existingAccounts = await this.accountsRepo.listByProvider(providerId);
      if (existingAccounts.length === 0) {
        const defaultAcctId = `acct_${crypto.randomUUID()}`;
        const acctNow = nowMs();
        await this.accountsRepo.create({
          id: defaultAcctId,
          provider_id: providerId,
          label: 'Default account',
          owner_note: 'Auto-created default account on first credential addition.',
          priority: 100,
          enabled: 1,
          health_status: 'unknown',
          created_at: acctNow,
          updated_at: acctNow,
        });
        await this.auditService.record('account.create', 'account', defaultAcctId, {
          provider_id: providerId,
          label: 'Default account',
          auto_created: true,
        });
        resolvedAccountId = defaultAcctId;
      } else if (existingAccounts.length === 1) {
        resolvedAccountId = existingAccounts[0]!.id;
      } else {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'Provider has multiple accounts; account_id is required when adding a credential.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'account_id',
        });
      }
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
      account_id: resolvedAccountId,
      label: input.label,
      encrypted_secret: ciphertext,
      encryption_key_version: keyVersion,
      key_fingerprint: fingerprint,
      enabled: (input.enabled ?? true) ? 1 : 0,
      health_status: 'unknown',
      created_at: now,
      updated_at: now,
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('credential.create', 'credential', id, {
      provider_id: providerId,
      account_id: resolvedAccountId,
      label: input.label,
      key_fingerprint: fingerprint,
    });

    const saved = await this.credentialsRepo.findById(id);
    return toMaskedCredentialDto(saved!);
  }

  async update(
    id: string,
    input: { account_id?: string; label?: string; enabled?: boolean; reset_health?: boolean },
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

    let reassigned = false;
    if (input.account_id !== undefined && input.account_id !== existing.account_id) {
      const targetAccount = await this.accountsRepo.findById(input.account_id);
      if (!targetAccount) {
        throw new RelayNestError({
          httpStatus: 404,
          code: 'not_found',
          message: 'Target account not found.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'account_id',
        });
      }
      if (targetAccount.provider_id !== existing.provider_id) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'Credentials can only be reassigned to an account under the same provider.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'account_id',
        });
      }
      reassigned = true;
    }

    await this.credentialsRepo.updateMetadata(id, {
      account_id: input.account_id,
      label: input.label,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : undefined,
      health_status: input.reset_health ? 'unknown' : undefined,
      cooldown_until: input.reset_health ? null : undefined,
      updated_at: nowMs(),
    });

    await invalidatePublicModelsCache(this.env.KV);

    if (reassigned) {
      await this.auditService.record('credential.reassign', 'credential', id, {
        provider_id: existing.provider_id,
        from_account_id: existing.account_id,
        to_account_id: input.account_id,
      });
    }
    if (
      !reassigned ||
      input.label !== undefined ||
      input.enabled !== undefined ||
      input.reset_health !== undefined
    ) {
      await this.auditService.record('credential.update', 'credential', id, {
        account_id: input.account_id,
        label: input.label,
        enabled: input.enabled,
        reset_health: input.reset_health,
      });
    }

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
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('credential.delete', 'credential', id, {
      provider_id: existing.provider_id,
      account_id: existing.account_id,
      label: existing.label,
    });
  }

  async testCredential(
    id: string,
    requestId: string,
  ): Promise<ConnectionTestResult & { credential: MaskedCredentialDto }> {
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

    const result = await executeConnectionTest(
      {
        providersRepo: this.providersRepo,
        accountsRepo: this.accountsRepo,
        credentialsRepo: this.credentialsRepo,
        encryptionService: this.encryptionService,
        alertsService: this.alertsService,
        quotaService: this.quotaService,
        settingsService: this.settingsService,
        routingRepo: this.routingRepo,
        env: this.env,
      },
      {
        mode: 'credential',
        provider,
        explicitCredentialId: cred.id,
        requestId,
      },
    );

    return {
      ...result,
      credential: result.credential ?? toMaskedCredentialDto(cred),
    };
  }
}
