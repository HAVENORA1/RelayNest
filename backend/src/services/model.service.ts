import type {
  CostClass,
  EligibilityMode,
  Env,
  GroupRequiredCapabilities,
  ModelCapabilities,
} from '../types';
import { ModelsRepository, type ModelRow } from '../repositories/models.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { AccountsRepository } from '../repositories/accounts.repository';
import { FallbackGroupsRepository } from '../repositories/fallback-groups.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import { SettingsRepository } from '../repositories/settings.repository';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { checkModelSatisfiesGroupFloor, parseCapabilities } from './fallback-group.service';
import { invalidatePublicModelsCache } from './cache';
import { resolveAdapter } from '../adapters';
import { GenericHttpMappingSchema, parseStrictBody } from '../schemas/admin.schema';
import { RelayNestError } from '../utils/errors';
import { validateProviderUrl } from '../utils/ssrf';
import { nowMs } from '../utils/time';

export interface ModelDto {
  id: string;
  provider_id: string;
  group_id: string;
  upstream_model_id: string;
  display_name: string;
  cost_class: CostClass;
  enabled: boolean;
  eligibility_mode: EligibilityMode;
  eligible_account_ids: string[];
  capabilities: ModelCapabilities;
  context_length: number | null;
  max_output_tokens: number | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export function toModelDto(row: ModelRow, eligibleAccountIds: string[] = []): ModelDto {
  return {
    id: row.id,
    provider_id: row.provider_id,
    group_id: row.group_id,
    upstream_model_id: row.upstream_model_id,
    display_name: row.display_name,
    cost_class: row.cost_class,
    enabled: row.enabled === 1,
    eligibility_mode: row.eligibility_mode ?? 'all_accounts',
    eligible_account_ids: row.eligibility_mode === 'selected_accounts' ? eligibleAccountIds : [],
    capabilities: parseCapabilities<ModelCapabilities>(row.capabilities_json, {
      text_chat: true,
      streaming: false,
      params: {},
    }),
    context_length: row.context_length,
    max_output_tokens: row.max_output_tokens,
    metadata: parseCapabilities<Record<string, unknown>>(row.metadata_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class ModelService {
  constructor(
    private readonly modelsRepo: ModelsRepository,
    private readonly providersRepo: ProvidersRepository,
    private readonly accountsRepo: AccountsRepository,
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly encryptionService: EncryptionService,
    private readonly auditService: AuditService,
    private readonly env: Env,
    private readonly settingsService: SettingsService = new SettingsService(new SettingsRepository(env.DB)),
  ) {}

  async list(filters?: { providerId?: string; groupId?: string }): Promise<ModelDto[]> {
    const rows = await this.modelsRepo.list(filters);
    const selectedIds = rows
      .filter((r) => r.eligibility_mode === 'selected_accounts')
      .map((r) => r.id);
    const eligibleMap = await this.modelsRepo.listEligibleAccountIdsByModels(selectedIds);
    return rows.map((r) => toModelDto(r, eligibleMap.get(r.id) ?? []));
  }

  private async validateEligibility(
    providerId: string,
    mode: EligibilityMode,
    rawIds?: string[],
  ): Promise<string[]> {
    const deduped = Array.from(new Set(rawIds ?? [])).sort();
    if (mode === 'all_accounts') {
      if (deduped.length > 0) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'eligible_account_ids must be omitted or empty when eligibility_mode is all_accounts.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'eligible_account_ids',
        });
      }
      return [];
    }

    if (deduped.length === 0) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'selected_accounts eligibility_mode requires at least one eligible account ID.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'eligible_account_ids',
      });
    }

    const providerAccounts = await this.accountsRepo.listByProvider(providerId);
    const validIds = new Set(providerAccounts.map((a) => a.id));
    for (const acctId of deduped) {
      if (!validIds.has(acctId)) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Eligible account "${acctId}" does not belong to this provider.`,
          type: 'invalid_request_error',
          retryable: false,
          param: 'eligible_account_ids',
        });
      }
    }
    return deduped;
  }

  async create(input: {
    provider_id: string;
    group_id: string;
    upstream_model_id: string;
    display_name: string;
    cost_class?: CostClass;
    enabled?: boolean;
    eligibility_mode?: EligibilityMode;
    eligible_account_ids?: string[];
    capabilities?: ModelCapabilities;
    context_length?: number | null;
    max_output_tokens?: number | null;
    metadata?: Record<string, unknown>;
  }): Promise<ModelDto> {
    const [provider, group] = await Promise.all([
      this.providersRepo.findById(input.provider_id),
      this.groupsRepo.findById(input.group_id),
    ]);

    if (!provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    if (!group) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Fallback group not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const dup = await this.modelsRepo.findDuplicateInGroup(
      input.group_id,
      input.provider_id,
      input.upstream_model_id,
    );
    if (dup) {
      throw new RelayNestError({
        httpStatus: 409,
        code: 'conflict',
        message: `Model "${input.upstream_model_id}" for this provider is already in this fallback group.`,
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const capabilities: ModelCapabilities = input.capabilities ?? {
      text_chat: true,
      streaming: false,
      params: {},
    };

    const floor = parseCapabilities<GroupRequiredCapabilities>(group.required_capabilities_json, {
      text_chat: true,
    });
    const missing = checkModelSatisfiesGroupFloor(capabilities, floor);
    if (missing.length > 0) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Model capabilities do not satisfy the fallback group's required floor (missing: ${missing.join(', ')}).`,
        type: 'invalid_request_error',
        retryable: false,
        missingFeatures: missing,
      });
    }

    const metadata = input.metadata ?? {};
    if (provider.adapter_type === 'generic_http' || metadata.generic_http !== undefined) {
      if (!metadata.generic_http) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'generic_http provider models require metadata.generic_http mapping.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'metadata.generic_http',
        });
      }
      parseStrictBody(GenericHttpMappingSchema, metadata.generic_http);
    }

    const eligibilityMode: EligibilityMode = input.eligibility_mode ?? 'all_accounts';
    const eligibleAccountIds = await this.validateEligibility(
      input.provider_id,
      eligibilityMode,
      input.eligible_account_ids,
    );

    const id = `mdl_${crypto.randomUUID()}`;
    const now = nowMs();

    await this.modelsRepo.create(
      {
        id,
        provider_id: input.provider_id,
        group_id: input.group_id,
        upstream_model_id: input.upstream_model_id,
        display_name: input.display_name,
        cost_class: input.cost_class ?? 'unknown',
        enabled: (input.enabled ?? true) ? 1 : 0,
        eligibility_mode: eligibilityMode,
        capabilities_json: JSON.stringify(capabilities),
        context_length: input.context_length ?? null,
        max_output_tokens: input.max_output_tokens ?? null,
        metadata_json: JSON.stringify(metadata),
        created_at: now,
        updated_at: now,
      },
      eligibleAccountIds,
    );

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('model.create', 'model', id, {
      provider_id: input.provider_id,
      group_id: input.group_id,
      upstream_model_id: input.upstream_model_id,
      cost_class: input.cost_class ?? 'unknown',
      eligibility_mode: eligibilityMode,
      eligible_account_count: eligibleAccountIds.length,
    });

    const created = await this.modelsRepo.findById(id);
    return toModelDto(created!, eligibleAccountIds);
  }

  async update(
    id: string,
    input: Partial<{
      group_id: string;
      upstream_model_id: string;
      display_name: string;
      cost_class: CostClass;
      enabled: boolean;
      eligibility_mode: EligibilityMode;
      eligible_account_ids: string[];
      capabilities: ModelCapabilities;
      context_length: number | null;
      max_output_tokens: number | null;
      metadata: Record<string, unknown>;
    }>,
  ): Promise<ModelDto> {
    const existing = await this.modelsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Model not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const nextGroupId = input.group_id ?? existing.group_id;
    const nextUpstreamId = input.upstream_model_id ?? existing.upstream_model_id;
    const [group, provider] = await Promise.all([
      this.groupsRepo.findById(nextGroupId),
      this.providersRepo.findById(existing.provider_id),
    ]);
    if (!group || !provider) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Target group or parent provider not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (nextGroupId !== existing.group_id || nextUpstreamId !== existing.upstream_model_id) {
      const dup = await this.modelsRepo.findDuplicateInGroup(nextGroupId, existing.provider_id, nextUpstreamId);
      if (dup && dup.id !== id) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Model "${nextUpstreamId}" for this provider is already in the target group.`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
    }

    const nextCaps =
      input.capabilities ??
      parseCapabilities<ModelCapabilities>(existing.capabilities_json, {
        text_chat: true,
        streaming: false,
        params: {},
      });
    const floor = parseCapabilities<GroupRequiredCapabilities>(group.required_capabilities_json, {
      text_chat: true,
    });
    const missing = checkModelSatisfiesGroupFloor(nextCaps, floor);
    if (missing.length > 0) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Updated model capabilities do not satisfy the fallback group's floor (missing: ${missing.join(', ')}).`,
        type: 'invalid_request_error',
        retryable: false,
        missingFeatures: missing,
      });
    }

    const nextMetadata =
      input.metadata ?? parseCapabilities<Record<string, unknown>>(existing.metadata_json, {});
    if (provider.adapter_type === 'generic_http' || nextMetadata.generic_http !== undefined) {
      if (!nextMetadata.generic_http) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: 'generic_http provider models require metadata.generic_http mapping.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'metadata.generic_http',
        });
      }
      parseStrictBody(GenericHttpMappingSchema, nextMetadata.generic_http);
    }

    let nextEligibilityMode: EligibilityMode | undefined;
    let nextEligibleIds: string[] | undefined;

    if (input.eligibility_mode !== undefined || input.eligible_account_ids !== undefined) {
      nextEligibilityMode = input.eligibility_mode ?? existing.eligibility_mode;
      if (nextEligibilityMode === 'all_accounts') {
        nextEligibleIds = await this.validateEligibility(
          existing.provider_id,
          'all_accounts',
          input.eligible_account_ids,
        );
      } else {
        const rawIds =
          input.eligible_account_ids !== undefined
            ? input.eligible_account_ids
            : await this.modelsRepo.listEligibleAccountIds(id);
        nextEligibleIds = await this.validateEligibility(
          existing.provider_id,
          'selected_accounts',
          rawIds,
        );
      }
    }

    await this.modelsRepo.update(id, {
      group_id: nextGroupId,
      upstream_model_id: nextUpstreamId,
      display_name: input.display_name ?? existing.display_name,
      cost_class: input.cost_class ?? existing.cost_class,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled,
      eligibility_mode: nextEligibilityMode,
      eligible_account_ids: nextEligibleIds,
      capabilities_json: JSON.stringify(nextCaps),
      context_length: input.context_length !== undefined ? input.context_length : existing.context_length,
      max_output_tokens:
        input.max_output_tokens !== undefined ? input.max_output_tokens : existing.max_output_tokens,
      metadata_json: JSON.stringify(nextMetadata),
      updated_at: nowMs(),
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('model.update', 'model', id, {
      group_id: nextGroupId,
      cost_class: input.cost_class ?? existing.cost_class,
      enabled: input.enabled,
      eligibility_mode: nextEligibilityMode,
      eligible_account_count: nextEligibleIds?.length,
    });

    const updated = await this.modelsRepo.findById(id);
    const finalEligibleIds =
      updated!.eligibility_mode === 'selected_accounts'
        ? await this.modelsRepo.listEligibleAccountIds(id)
        : [];
    return toModelDto(updated!, finalEligibleIds);
  }

  async updateEligibleAccounts(
    id: string,
    input: { eligibility_mode: EligibilityMode; eligible_account_ids?: string[] },
  ): Promise<ModelDto> {
    const existing = await this.modelsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Model not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const validIds = await this.validateEligibility(
      existing.provider_id,
      input.eligibility_mode,
      input.eligible_account_ids,
    );
    await this.modelsRepo.updateEligibility(id, input.eligibility_mode, validIds, nowMs());
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('model.update_eligibility', 'model', id, {
      eligibility_mode: input.eligibility_mode,
      eligible_account_ids: validIds,
    });

    const updated = await this.modelsRepo.findById(id);
    return toModelDto(updated!, validIds);
  }

  async delete(id: string): Promise<void> {
    const existing = await this.modelsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Model not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await this.modelsRepo.delete(id);
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('model.delete', 'model', id, {
      upstream_model_id: existing.upstream_model_id,
    });
  }

  async testAvailability(id: string, requestId: string): Promise<{
    ok: boolean;
    available: boolean | null;
    message: string;
  }> {
    const model = await this.modelsRepo.findById(id);
    if (!model) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Model not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const provider = await this.providersRepo.findById(model.provider_id);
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
    validateProviderUrl(provider.base_url, {
      environment: this.env.ENVIRONMENT,
      hostAllowlist,
    });

    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
    if (!adapter.listRemoteModels) {
      return {
        ok: false,
        available: null,
        message: 'Remote model listing is not supported for this adapter.',
      };
    }

    const [accounts, creds, eligibleIds] = await Promise.all([
      this.accountsRepo.listByProvider(provider.id),
      this.credentialsRepo.listByProvider(provider.id),
      model.eligibility_mode === 'selected_accounts'
        ? this.modelsRepo.listEligibleAccountIds(model.id)
        : Promise.resolve<string[]>([]),
    ]);
    const eligibleSet =
      model.eligibility_mode === 'selected_accounts' ? new Set(eligibleIds) : null;
    const allowedEnabledAcctIds = new Set(
      accounts
        .filter((a) => a.enabled === 1 && (eligibleSet === null || eligibleSet.has(a.id)))
        .map((a) => a.id),
    );
    const activeCred =
      creds.find((c) => c.enabled === 1 && allowedEnabledAcctIds.has(c.account_id)) ??
      creds.find((c) => c.enabled === 1) ??
      creds[0];
    if (!activeCred) {
      return {
        ok: false,
        available: null,
        message: 'No credential configured on parent provider to verify model.',
      };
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
      const remote = await adapter.listRemoteModels({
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
      const found = remote.some((r) => r.id === model.upstream_model_id);
      return {
        ok: found,
        available: found,
        message: found
          ? `Model "${model.upstream_model_id}" was confirmed in provider remote list.`
          : `Model "${model.upstream_model_id}" was not listed by provider.`,
      };
    } catch (err) {
      return {
        ok: false,
        available: null,
        message: err instanceof Error ? err.message : 'Model availability check failed.',
      };
    }
  }
}
