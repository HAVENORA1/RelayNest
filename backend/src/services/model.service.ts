import type { CostClass, Env, GroupRequiredCapabilities, ModelCapabilities } from '../types';
import { ModelsRepository, type ModelRow } from '../repositories/models.repository';
import { ProvidersRepository } from '../repositories/providers.repository';
import { FallbackGroupsRepository } from '../repositories/fallback-groups.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import { EncryptionService } from './encryption.service';
import { AuditService } from './audit.service';
import { checkModelSatisfiesGroupFloor, parseCapabilities } from './fallback-group.service';
import { invalidatePublicModelsCache } from './cache';
import { resolveAdapter } from '../adapters';
import { GenericHttpMappingSchema, parseStrictBody } from '../schemas/admin.schema';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface ModelDto {
  id: string;
  provider_id: string;
  group_id: string;
  upstream_model_id: string;
  display_name: string;
  cost_class: CostClass;
  enabled: boolean;
  capabilities: ModelCapabilities;
  context_length: number | null;
  max_output_tokens: number | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export function toModelDto(row: ModelRow): ModelDto {
  return {
    id: row.id,
    provider_id: row.provider_id,
    group_id: row.group_id,
    upstream_model_id: row.upstream_model_id,
    display_name: row.display_name,
    cost_class: row.cost_class,
    enabled: row.enabled === 1,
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
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly encryptionService: EncryptionService,
    private readonly auditService: AuditService,
    private readonly env: Env,
  ) {}

  async list(filters?: { providerId?: string; groupId?: string }): Promise<ModelDto[]> {
    const rows = await this.modelsRepo.list(filters);
    return rows.map(toModelDto);
  }

  async create(input: {
    provider_id: string;
    group_id: string;
    upstream_model_id: string;
    display_name: string;
    cost_class?: CostClass;
    enabled?: boolean;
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

    const id = `mdl_${crypto.randomUUID()}`;
    const now = nowMs();

    await this.modelsRepo.create({
      id,
      provider_id: input.provider_id,
      group_id: input.group_id,
      upstream_model_id: input.upstream_model_id,
      display_name: input.display_name,
      cost_class: input.cost_class ?? 'unknown',
      enabled: (input.enabled ?? true) ? 1 : 0,
      capabilities_json: JSON.stringify(capabilities),
      context_length: input.context_length ?? null,
      max_output_tokens: input.max_output_tokens ?? null,
      metadata_json: JSON.stringify(metadata),
      created_at: now,
      updated_at: now,
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('model.create', 'model', id, {
      provider_id: input.provider_id,
      group_id: input.group_id,
      upstream_model_id: input.upstream_model_id,
      cost_class: input.cost_class ?? 'unknown',
    });

    const created = await this.modelsRepo.findById(id);
    return toModelDto(created!);
  }

  async update(
    id: string,
    input: Partial<{
      group_id: string;
      upstream_model_id: string;
      display_name: string;
      cost_class: CostClass;
      enabled: boolean;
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

    await this.modelsRepo.update(id, {
      group_id: nextGroupId,
      upstream_model_id: nextUpstreamId,
      display_name: input.display_name ?? existing.display_name,
      cost_class: input.cost_class ?? existing.cost_class,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled,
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
    });

    const updated = await this.modelsRepo.findById(id);
    return toModelDto(updated!);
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

    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
    if (!adapter.listRemoteModels) {
      return {
        ok: false,
        available: null,
        message: 'Remote model listing is not supported for this adapter.',
      };
    }

    const creds = await this.credentialsRepo.listByProvider(provider.id);
    const activeCred = creds.find((c) => c.enabled === 1) ?? creds[0];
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
