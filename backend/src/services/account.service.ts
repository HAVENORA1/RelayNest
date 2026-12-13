import type { AccountAvailability, Env, HealthStatus } from '../types';
import { AccountsRepository, type AccountRow } from '../repositories/accounts.repository';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { RoutingRepository } from '../repositories/routing.repository';
import { AlertsService } from './alerts.service';
import { AuditService } from './audit.service';
import { invalidatePublicModelsCache } from './cache';
import { executeConnectionTest, type ConnectionTestResult } from './connection-test';
import { toMaskedCredentialDto, type MaskedCredentialDto } from './credential.service';
import { EncryptionService } from './encryption.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface AccountDto {
  id: string;
  provider_id: string;
  label: string;
  owner_note: string | null;
  priority: number;
  enabled: boolean;
  health_status: HealthStatus;
  circuit_open_until: number | null;
  half_open_probe_expires_at: number | null;
  consecutive_failures: number;
  last_failure_at: number | null;
  last_used_at: number | null;
  last_error_code: string | null;
  last_health_check_at: number | null;
  credential_count: number;
  enabled_credential_count: number;
  usable_credential_count: number;
  invalid_credential_count: number;
  cooldown_credential_count: number;
  effective_availability: AccountAvailability;
  created_at: number;
  updated_at: number;
}

export interface AccountDetailDto extends AccountDto {
  credentials: MaskedCredentialDto[];
  eligible_model_ids: string[];
}

export function computeAccountRollups(
  account: AccountRow,
  creds: CredentialRow[],
  now = nowMs(),
): {
  credential_count: number;
  enabled_credential_count: number;
  usable_credential_count: number;
  invalid_credential_count: number;
  cooldown_credential_count: number;
  effective_availability: AccountAvailability;
} {
  let enabledCount = 0;
  let usableCount = 0;
  let invalidCount = 0;
  let cooldownCount = 0;
  let nonInvalidEnabledCount = 0;

  for (const c of creds) {
    const isCoolingDown =
      c.health_status === 'cooldown' || (c.cooldown_until !== null && c.cooldown_until > now);
    if (c.health_status === 'invalid') invalidCount += 1;
    if (isCoolingDown) cooldownCount += 1;
    if (c.enabled === 1) {
      enabledCount += 1;
      if (c.health_status !== 'invalid') {
        nonInvalidEnabledCount += 1;
        if (!isCoolingDown || (c.cooldown_until !== null && c.cooldown_until <= now)) {
          usableCount += 1;
        }
      }
    }
  }

  let effectiveAvailability: AccountAvailability;
  if (account.enabled !== 1) {
    effectiveAvailability = 'disabled';
  } else if (creds.length === 0) {
    effectiveAvailability = 'no_credentials';
  } else if (enabledCount === 0) {
    effectiveAvailability = 'all_credentials_disabled';
  } else if (nonInvalidEnabledCount === 0) {
    effectiveAvailability = 'all_credentials_invalid';
  } else if (
    (account.circuit_open_until !== null && account.circuit_open_until > now) ||
    usableCount === 0
  ) {
    effectiveAvailability = 'cooldown';
  } else {
    effectiveAvailability = 'usable';
  }

  return {
    credential_count: creds.length,
    enabled_credential_count: enabledCount,
    usable_credential_count: usableCount,
    invalid_credential_count: invalidCount,
    cooldown_credential_count: cooldownCount,
    effective_availability: effectiveAvailability,
  };
}

export function toAccountDto(
  row: AccountRow,
  creds: CredentialRow[],
  now = nowMs(),
): AccountDto {
  const rollups = computeAccountRollups(row, creds, now);
  return {
    id: row.id,
    provider_id: row.provider_id,
    label: row.label,
    owner_note: row.owner_note,
    priority: row.priority,
    enabled: row.enabled === 1,
    health_status: row.health_status,
    circuit_open_until: row.circuit_open_until,
    half_open_probe_expires_at: row.half_open_probe_expires_at,
    consecutive_failures: row.consecutive_failures,
    last_failure_at: row.last_failure_at,
    last_used_at: row.last_used_at,
    last_error_code: row.last_error_code,
    last_health_check_at: row.last_health_check_at,
    ...rollups,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class AccountService {
  constructor(
    private readonly accountsRepo: AccountsRepository,
    private readonly providersRepo: ProvidersRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly encryptionService: EncryptionService,
    private readonly auditService: AuditService,
    private readonly alertsService: AlertsService,
    private readonly quotaService: QuotaService,
    private readonly settingsService: SettingsService,
    private readonly env: Env,
    private readonly routingRepo?: RoutingRepository,
  ) {}

  async list(providerId?: string): Promise<AccountDto[]> {
    const accounts = providerId
      ? await this.accountsRepo.listByProvider(providerId)
      : await this.accountsRepo.list();
    const creds = providerId
      ? await this.credentialsRepo.listByProvider(providerId)
      : await this.credentialsRepo.listAll();
    const credsByAccount = new Map<string, CredentialRow[]>();
    for (const c of creds) {
      const list = credsByAccount.get(c.account_id) ?? [];
      list.push(c);
      credsByAccount.set(c.account_id, list);
    }
    const now = nowMs();
    return accounts.map((a) => toAccountDto(a, credsByAccount.get(a.id) ?? [], now));
  }

  async listByProvider(providerId: string): Promise<AccountDto[]> {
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
    return this.list(providerId);
  }

  async getById(id: string): Promise<AccountDetailDto> {
    const row = await this.accountsRepo.findById(id);
    if (!row) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const [creds, eligibleModelIds] = await Promise.all([
      this.credentialsRepo.listByAccount(id),
      this.accountsRepo.listEligibleModelIds(id),
    ]);
    return {
      ...toAccountDto(row, creds),
      credentials: creds.map(toMaskedCredentialDto),
      eligible_model_ids: eligibleModelIds,
    };
  }

  async create(
    providerId: string,
    input: {
      label: string;
      owner_note?: string | null;
      priority?: number;
      enabled?: boolean;
    },
  ): Promise<AccountDto> {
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

    const dup = await this.accountsRepo.findByProviderAndLabel(providerId, input.label);
    if (dup) {
      throw new RelayNestError({
        httpStatus: 409,
        code: 'conflict',
        message: `Account label "${input.label}" already exists under this provider.`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'label',
      });
    }

    const id = `acct_${crypto.randomUUID()}`;
    const now = nowMs();
    await this.accountsRepo.create({
      id,
      provider_id: providerId,
      label: input.label,
      owner_note: input.owner_note ?? null,
      priority: input.priority ?? 100,
      enabled: (input.enabled ?? true) ? 1 : 0,
      health_status: 'unknown',
      created_at: now,
      updated_at: now,
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('account.create', 'account', id, {
      provider_id: providerId,
      label: input.label,
      priority: input.priority ?? 100,
      enabled: input.enabled ?? true,
    });

    const created = await this.accountsRepo.findById(id);
    return toAccountDto(created!, []);
  }

  async update(
    id: string,
    input: {
      label?: string;
      owner_note?: string | null;
      priority?: number;
      enabled?: boolean;
      reset_health?: boolean;
    },
  ): Promise<AccountDto> {
    const current = await this.accountsRepo.findById(id);
    if (!current) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (input.label && input.label.toLowerCase() !== current.label.toLowerCase()) {
      const dup = await this.accountsRepo.findByProviderAndLabel(current.provider_id, input.label);
      if (dup && dup.id !== id) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Account label "${input.label}" already exists under this provider.`,
          type: 'invalid_request_error',
          retryable: false,
          param: 'label',
        });
      }
    }

    const now = nowMs();
    await this.accountsRepo.updateMetadata(id, {
      label: input.label ?? current.label,
      owner_note: input.owner_note !== undefined ? input.owner_note : current.owner_note,
      priority: input.priority ?? current.priority,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled,
      updated_at: now,
    });

    if (input.reset_health) {
      await this.accountsRepo.resetHealthManual(id, now);
    }

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('account.update', 'account', id, {
      provider_id: current.provider_id,
      label: input.label,
      priority: input.priority,
      enabled: input.enabled,
      reset_health: input.reset_health,
    });

    const [updated, creds] = await Promise.all([
      this.accountsRepo.findById(id),
      this.credentialsRepo.listByAccount(id),
    ]);
    return toAccountDto(updated!, creds);
  }

  async resetHealth(id: string): Promise<AccountDto> {
    const current = await this.accountsRepo.findById(id);
    if (!current) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    await this.accountsRepo.resetHealthManual(id, nowMs());
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('account.reset_health', 'account', id, {
      provider_id: current.provider_id,
      previous_health_status: current.health_status,
      previous_consecutive_failures: current.consecutive_failures,
      had_open_circuit: current.circuit_open_until !== null,
      had_probe_lease: current.half_open_probe_token !== null,
    });

    const [updated, creds] = await Promise.all([
      this.accountsRepo.findById(id),
      this.credentialsRepo.listByAccount(id),
    ]);
    return toAccountDto(updated!, creds);
  }

  async delete(
    id: string,
    opts?: {
      reassignToAccountId?: string;
      transferModelEligibility?: boolean;
      onEmptyModelEligibility?: 'switch_to_all_accounts' | 'disable_models';
      confirmLastAccount?: boolean;
    },
  ): Promise<void> {
    const account = await this.accountsRepo.findById(id);
    if (!account) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (opts?.transferModelEligibility && !opts?.reassignToAccountId) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'transfer_model_eligibility requires reassign_to_account_id.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'reassign_to_account_id',
      });
    }

    if (opts?.reassignToAccountId) {
      if (opts.reassignToAccountId === id) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'reassign_to_account_id cannot equal the account being deleted.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'reassign_to_account_id',
        });
      }
      const target = await this.accountsRepo.findById(opts.reassignToAccountId);
      if (!target) {
        throw new RelayNestError({
          httpStatus: 404,
          code: 'not_found',
          message: 'Reassignment target account not found.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'reassign_to_account_id',
        });
      }
      if (target.provider_id !== account.provider_id) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'Reassignment target account must belong to the same provider.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'reassign_to_account_id',
        });
      }
    }

    const now = nowMs();
    try {
      await this.accountsRepo.deleteGuarded({
        accountId: id,
        providerId: account.provider_id,
        now,
        reassignToAccountId: opts?.reassignToAccountId,
        transferModelEligibility: opts?.transferModelEligibility,
        onEmptyModelEligibility: opts?.onEmptyModelEligibility,
        confirmLastAccount: opts?.confirmLastAccount,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('selected_accounts_empty_eligibility')) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message:
            'Deleting this account would leave one or more selected_accounts models without eligible accounts. Reassign with transfer_model_eligibility=true, update model eligibility, or specify on_empty_model_eligibility=switch_to_all_accounts|disable_models.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (msg.includes('last_account_on_active_provider')) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message:
            'Cannot delete the last account on an enabled provider while enabled models exist unless confirm_last_account=true.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (msg.includes('invalid_reassign_target')) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'Reassignment target account does not exist or belongs to a different provider.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'reassign_to_account_id',
        });
      }
      if (msg.includes('malformed JSON')) {
        // SQLite json(...) batch assertion raised an atomic rollback:
        // distinguish concurrent target disappearance vs last-account guard cleanly.
        if (opts?.reassignToAccountId) {
          const targetNow = await this.accountsRepo.findById(opts.reassignToAccountId);
          if (!targetNow || targetNow.provider_id !== account.provider_id) {
            throw new RelayNestError({
              httpStatus: 422,
              code: 'validation_failed',
              message:
                'Reassignment target account does not exist or belongs to a different provider.',
              type: 'invalid_request_error',
              retryable: false,
              param: 'reassign_to_account_id',
            });
          }
        }
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message:
            'Cannot delete the last account on an enabled provider while enabled models exist unless confirm_last_account=true.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (msg.includes('FOREIGN KEY') || msg.includes('SQLITE_CONSTRAINT')) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message:
            'Cannot delete account while credentials still reference it. Pass reassign_to_account_id or remove its credentials first.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      throw err;
    }

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('account.delete', 'account', id, {
      provider_id: account.provider_id,
      label: account.label,
      reassign_to_account_id: opts?.reassignToAccountId ?? null,
      transfer_model_eligibility: opts?.transferModelEligibility ?? false,
      on_empty_model_eligibility: opts?.onEmptyModelEligibility ?? null,
      confirm_last_account: opts?.confirmLastAccount ?? false,
    });
  }

  async testConnection(
    id: string,
    requestId: string,
    credentialId?: string,
  ): Promise<ConnectionTestResult> {
    const account = await this.accountsRepo.findById(id);
    if (!account) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const provider = await this.providersRepo.findById(account.provider_id);
    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Parent provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    return executeConnectionTest(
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
        mode: 'account',
        provider,
        explicitAccountId: account.id,
        explicitCredentialId: credentialId,
        requestId,
      },
    );
  }
}
