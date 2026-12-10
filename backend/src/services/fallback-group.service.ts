import type { Env, GroupRequiredCapabilities, ModelCapabilities } from '../types';
import { FallbackGroupsRepository, type FallbackGroupRow } from '../repositories/fallback-groups.repository';
import { ModelsRepository } from '../repositories/models.repository';
import { AuditService } from './audit.service';
import { invalidatePublicModelsCache } from './cache';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface FallbackGroupDto {
  id: string;
  public_id: string;
  display_name: string;
  required_capabilities: GroupRequiredCapabilities;
  notes: string | null;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export function parseCapabilities<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

export function checkModelSatisfiesGroupFloor(
  modelCaps: ModelCapabilities,
  floor: GroupRequiredCapabilities,
): string[] {
  const missing: string[] = [];
  if (floor.text_chat && !modelCaps.text_chat) missing.push('text_chat');
  if (floor.streaming && !modelCaps.streaming) missing.push('streaming');

  if (floor.params) {
    for (const [param, required] of Object.entries(floor.params)) {
      if (required && modelCaps.params?.[param] !== true) {
        missing.push(param);
      }
    }
  }

  if (floor.roles) {
    for (const role of ['system', 'user', 'assistant'] as const) {
      if (floor.roles[role] && modelCaps.roles?.[role] !== true) {
        missing.push(`role:${role}`);
      }
    }
  }
  return missing;
}

export function toGroupDto(row: FallbackGroupRow): FallbackGroupDto {
  return {
    id: row.id,
    public_id: row.public_id,
    display_name: row.display_name,
    required_capabilities: parseCapabilities<GroupRequiredCapabilities>(row.required_capabilities_json, {
      text_chat: true,
    }),
    notes: row.notes,
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class FallbackGroupService {
  constructor(
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly modelsRepo: ModelsRepository,
    private readonly auditService: AuditService,
    private readonly env: Env,
  ) {}

  async list(): Promise<FallbackGroupDto[]> {
    const rows = await this.groupsRepo.list();
    return rows.map(toGroupDto);
  }

  async getDetail(id: string): Promise<FallbackGroupDto & { members: unknown[] }> {
    const group = await this.groupsRepo.findById(id);
    if (!group) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Fallback group not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const members = await this.modelsRepo.list({ groupId: id });
    return {
      ...toGroupDto(group),
      members: members.map((m) => ({
        id: m.id,
        provider_id: m.provider_id,
        upstream_model_id: m.upstream_model_id,
        display_name: m.display_name,
        cost_class: m.cost_class,
        enabled: m.enabled === 1,
        capabilities: parseCapabilities(m.capabilities_json, { text_chat: true, streaming: false, params: {} }),
        max_output_tokens: m.max_output_tokens,
      })),
    };
  }

  async create(input: {
    public_id: string;
    display_name: string;
    required_capabilities?: GroupRequiredCapabilities;
    notes?: string | null;
    enabled?: boolean;
  }): Promise<FallbackGroupDto> {
    const existing = await this.groupsRepo.findByPublicId(input.public_id);
    if (existing) {
      throw new RelayNestError({
        httpStatus: 409,
        code: 'conflict',
        message: `Fallback group "${input.public_id}" already exists.`,
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const id = `grp_${crypto.randomUUID()}`;
    const now = nowMs();
    const floor = input.required_capabilities ?? { text_chat: true };

    await this.groupsRepo.create({
      id,
      public_id: input.public_id,
      display_name: input.display_name,
      required_capabilities_json: JSON.stringify(floor),
      notes: input.notes ?? null,
      enabled: (input.enabled ?? true) ? 1 : 0,
      created_at: now,
      updated_at: now,
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('group.create', 'fallback_group', id, {
      public_id: input.public_id,
    });

    const created = await this.groupsRepo.findById(id);
    return toGroupDto(created!);
  }

  async update(
    id: string,
    input: {
      public_id?: string;
      display_name?: string;
      required_capabilities?: GroupRequiredCapabilities;
      notes?: string | null;
      enabled?: boolean;
    },
  ): Promise<FallbackGroupDto> {
    const existing = await this.groupsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Fallback group not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (input.public_id && input.public_id !== existing.public_id) {
      const dup = await this.groupsRepo.findByPublicId(input.public_id);
      if (dup && dup.id !== id) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Fallback group "${input.public_id}" already exists.`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
    }

    const nextFloor = input.required_capabilities
      ? input.required_capabilities
      : parseCapabilities<GroupRequiredCapabilities>(existing.required_capabilities_json, {
          text_chat: true,
        });

    if (input.required_capabilities) {
      const members = await this.modelsRepo.list({ groupId: id });
      for (const m of members) {
        if (m.enabled !== 1) continue;
        const caps = parseCapabilities<ModelCapabilities>(m.capabilities_json, {
          text_chat: false,
          streaming: false,
          params: {},
        });
        const missing = checkModelSatisfiesGroupFloor(caps, nextFloor);
        if (missing.length > 0) {
          throw new RelayNestError({
            httpStatus: 422,
            code: 'validation_failed',
            message: `Member model "${m.upstream_model_id}" does not satisfy the updated capability floor (missing: ${missing.join(', ')}).`,
            type: 'invalid_request_error',
            retryable: false,
            missingFeatures: missing,
          });
        }
      }
    }

    await this.groupsRepo.update(id, {
      public_id: input.public_id ?? existing.public_id,
      display_name: input.display_name ?? existing.display_name,
      required_capabilities_json: JSON.stringify(nextFloor),
      notes: input.notes !== undefined ? input.notes : existing.notes,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled,
      updated_at: nowMs(),
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('group.update', 'fallback_group', id, {
      public_id: input.public_id ?? existing.public_id,
      enabled: input.enabled,
    });

    const updated = await this.groupsRepo.findById(id);
    return toGroupDto(updated!);
  }

  async delete(id: string): Promise<void> {
    const existing = await this.groupsRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Fallback group not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    await this.groupsRepo.deleteWithModels(id);
    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('group.delete', 'fallback_group', id, {
      public_id: existing.public_id,
    });
  }
}
