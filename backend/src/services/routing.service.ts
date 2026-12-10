import type { Env, GroupRequiredCapabilities, ModelCapabilities, SelectionStrategy } from '../types';
import type { ProviderAdapter } from '../adapters/adapter.interface';
import { resolveAdapter } from '../adapters';
import { RoutingRepository, type RoutingPolicyRow } from '../repositories/routing.repository';
import { ModelsRepository, type CandidateModelRow } from '../repositories/models.repository';
import { FallbackGroupsRepository } from '../repositories/fallback-groups.repository';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { UsageRepository } from '../repositories/usage.repository';
import { SettingsService } from './settings.service';
import { AuditService } from './audit.service';
import { checkModelSatisfiesGroupFloor, parseCapabilities } from './fallback-group.service';
import {
  invalidatePublicModelsCache,
  readPublicModelsCache,
  writePublicModelsCache,
} from './cache';
import type { ValidatedChatRequest } from '../schemas/gateway.schema';
import { RelayNestError } from '../utils/errors';
import { nowMs, utcDateString } from '../utils/time';

export interface ResolvedCandidate {
  member: CandidateModelRow;
  credential: CredentialRow;
  adapter: ProviderAdapter;
  modelCapabilities: ModelCapabilities;
  modelMetadata: Record<string, unknown>;
}

export class RoutingService {
  constructor(
    private readonly routingRepo: RoutingRepository,
    private readonly modelsRepo: ModelsRepository,
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly usageRepo: UsageRepository,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
    private readonly env: Env,
  ) {}

  async getActivePolicy(): Promise<RoutingPolicyRow> {
    const policy = await this.routingRepo.getActivePolicy();
    if (!policy) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'No active routing policy configured.',
        type: 'api_error',
        retryable: true,
      });
    }
    return policy;
  }

  async updatePolicy(input: Partial<{
    selection_strategy: SelectionStrategy;
    free_only: boolean;
    auto_routing_enabled: boolean;
    max_total_attempts: number;
    max_per_provider_attempts: number;
    request_timeout_ms: number;
    cooldown_seconds: number;
    circuit_failure_threshold: number;
    circuit_window_seconds: number;
    circuit_cooldown_seconds: number;
  }>): Promise<RoutingPolicyRow> {
    const current = await this.getActivePolicy();
    const nextTimeout = input.request_timeout_ms ?? current.request_timeout_ms;
    const platformCap = await this.settingsService.getVerifiedPlatformRequestCapMs();
    if (platformCap !== null && nextTimeout > platformCap) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `request_timeout_ms (${nextTimeout}) exceeds verified platform cap (${platformCap}).`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'request_timeout_ms',
      });
    }

    await this.routingRepo.updatePolicy(current.id, {
      selection_strategy: input.selection_strategy ?? current.selection_strategy,
      free_only: input.free_only !== undefined ? (input.free_only ? 1 : 0) : current.free_only,
      auto_routing_enabled:
        input.auto_routing_enabled !== undefined
          ? input.auto_routing_enabled
            ? 1
            : 0
          : current.auto_routing_enabled,
      max_total_attempts: input.max_total_attempts ?? current.max_total_attempts,
      max_per_provider_attempts:
        input.max_per_provider_attempts ?? current.max_per_provider_attempts,
      request_timeout_ms: nextTimeout,
      cooldown_seconds: input.cooldown_seconds ?? current.cooldown_seconds,
      circuit_failure_threshold:
        input.circuit_failure_threshold ?? current.circuit_failure_threshold,
      circuit_window_seconds: input.circuit_window_seconds ?? current.circuit_window_seconds,
      circuit_cooldown_seconds:
        input.circuit_cooldown_seconds ?? current.circuit_cooldown_seconds,
      retry_policy_json: current.retry_policy_json,
      updated_at: nowMs(),
    });

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('routing.update', 'routing_policy', current.id, {
      selection_strategy: input.selection_strategy,
      free_only: input.free_only,
      auto_routing_enabled: input.auto_routing_enabled,
      max_total_attempts: input.max_total_attempts,
      request_timeout_ms: input.request_timeout_ms,
    });

    return this.getActivePolicy();
  }

  /**
   * Lists public models for GET /v1/models with KV read-through cache and D1 fallback.
   * Respects enabled groups, enabled models/providers, capability floor, and free_only policy.
   */
  async listPublicModels(): Promise<{
    object: 'list';
    data: Array<{ id: string; object: 'model'; created: number; owned_by: string }>;
  }> {
    const cached = await readPublicModelsCache(this.env.KV);
    if (cached && typeof cached === 'object' && Array.isArray((cached as { data?: unknown[] }).data)) {
      return cached as {
        object: 'list';
        data: Array<{ id: string; object: 'model'; created: number; owned_by: string }>;
      };
    }

    const [policy, members, groups] = await Promise.all([
      this.getActivePolicy(),
      this.modelsRepo.listCandidateMembers('auto'),
      this.groupsRepo.list(),
    ]);

    const groupCreatedMap = new Map<string, number>();
    for (const g of groups) {
      groupCreatedMap.set(g.public_id, Math.floor(g.created_at / 1000));
    }

    const eligiblePublicIds = new Set<string>();
    for (const m of members) {
      if (policy.free_only === 1 && m.cost_class !== 'free') continue;
      const modelCaps = parseCapabilities<ModelCapabilities>(m.capabilities_json, {
        text_chat: false,
        streaming: false,
        params: {},
      });
      const floor = parseCapabilities<GroupRequiredCapabilities>(m.required_capabilities_json, {
        text_chat: true,
      });
      const adapter = resolveAdapter(m.adapter_type, m.base_url, m.provider_name);
      if (!adapter.capabilities.textChat || !modelCaps.text_chat) continue;
      if (checkModelSatisfiesGroupFloor(modelCaps, floor).length > 0) continue;
      eligiblePublicIds.add(m.public_id);
    }

    const nowSec = Math.floor(nowMs() / 1000);
    const data: Array<{ id: string; object: 'model'; created: number; owned_by: string }> = [];
    if (policy.auto_routing_enabled === 1) {
      data.push({ id: 'auto', object: 'model', created: nowSec, owned_by: 'relaynest' });
    }
    for (const publicId of [...eligiblePublicIds].sort()) {
      data.push({
        id: publicId,
        object: 'model',
        created: groupCreatedMap.get(publicId) ?? nowSec,
        owned_by: 'relaynest',
      });
    }

    const response = { object: 'list' as const, data };
    await writePublicModelsCache(this.env.KV, response);
    return response;
  }

  /**
   * Resolves ordered compatible candidates for POST /v1/chat/completions following exact error precedence:
   * 0. Group/auto validation (404 / 400 auto_routing_disabled / 503 if enabled group has 0 enabled members)
   * 1. Two-layer capability compatibility (400 streaming_not_supported / no_compatible_candidate)
   * 2. Free-only policy (503 no_provider_available reason: "free_only")
   * 3. Provider circuit & credential health/cooldown (503 no_provider_available + retry_after_seconds)
   */
  async resolveCandidates(
    req: ValidatedChatRequest,
    policy: RoutingPolicyRow,
    now: number,
  ): Promise<ResolvedCandidate[]> {
    if (req.model === 'auto') {
      if (policy.auto_routing_enabled !== 1) {
        throw new RelayNestError({
          httpStatus: 400,
          code: 'auto_routing_disabled',
          message: 'Auto routing is disabled by policy. Specify a configured model id from /v1/models.',
          type: 'invalid_request_error',
          retryable: false,
          param: 'model',
        });
      }
    } else {
      const group = await this.groupsRepo.findByPublicId(req.model);
      if (!group || group.enabled !== 1) {
        throw new RelayNestError({
          httpStatus: 404,
          code: 'model_not_found',
          message: `Model "${req.model}" is not configured or enabled.`,
          type: 'invalid_request_error',
          retryable: false,
          param: 'model',
        });
      }
    }

    const members = await this.modelsRepo.listCandidateMembers(req.model);
    if (members.length === 0) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        message: 'No enabled provider models are configured for the requested target.',
        type: 'api_error',
        retryable: true,
        model: req.model,
      });
    }

    // 1. Capability checks across ALL enabled members (ignoring free_only and cooldown/circuit)
    const missingUnion = new Set<string>();
    const compatibleMembers: Array<{
      member: CandidateModelRow;
      adapter: ProviderAdapter;
      caps: ModelCapabilities;
      metadata: Record<string, unknown>;
    }> = [];
    let onlyStreamingMissing = req.stream;

    for (const m of members) {
      const adapter = resolveAdapter(m.adapter_type, m.base_url, m.provider_name);
      const caps = parseCapabilities<ModelCapabilities>(m.capabilities_json, {
        text_chat: false,
        streaming: false,
        params: {},
      });
      const floor = parseCapabilities<GroupRequiredCapabilities>(m.required_capabilities_json, {
        text_chat: true,
      });
      const missing = this.findMissingCapabilities(req, adapter, caps, floor, m.max_output_tokens);
      if (missing.length === 0) {
        compatibleMembers.push({
          member: m,
          adapter,
          caps,
          metadata: parseCapabilities<Record<string, unknown>>(m.metadata_json, {}),
        });
      } else {
        for (const feat of missing) missingUnion.add(feat);
        if (!missing.includes('streaming') || missing.length > 1) {
          onlyStreamingMissing = false;
        }
      }
    }

    if (compatibleMembers.length === 0) {
      if (req.stream && (onlyStreamingMissing || (missingUnion.has('streaming') && missingUnion.size === 1))) {
        throw new RelayNestError({
          httpStatus: 400,
          code: 'streaming_not_supported',
          message: 'No candidate in the requested model group supports streaming.',
          type: 'invalid_request_error',
          retryable: false,
          model: req.model,
          missingFeatures: ['streaming'],
        });
      }
      throw new RelayNestError({
        httpStatus: 400,
        code: 'no_compatible_candidate',
        message: 'No candidate supports all requested features without losing parameters or limits.',
        type: 'invalid_request_error',
        retryable: false,
        model: req.model,
        missingFeatures: [...missingUnion].sort(),
      });
    }

    // 2. Free-only policy filter
    const policyMembers =
      policy.free_only === 1
        ? compatibleMembers.filter((c) => c.member.cost_class === 'free')
        : compatibleMembers;

    if (policyMembers.length === 0) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        message: 'Compatible models exist, but free-only mode excludes all of them.',
        type: 'api_error',
        retryable: false,
        model: req.model,
        reason: 'free_only',
      });
    }

    // 3. Transient provider circuit & credential health/cooldown filters
    const providerIds = [...new Set(policyMembers.map((c) => c.member.provider_id))];
    const enabledCreds = await this.credentialsRepo.listAllEnabledByProviders(providerIds);

    const credsByProvider = new Map<string, CredentialRow[]>();
    for (const cred of enabledCreds) {
      const list = credsByProvider.get(cred.provider_id) ?? [];
      list.push(cred);
      credsByProvider.set(cred.provider_id, list);
    }

    let earliestRetryAt: number | null = null;
    const trackRetryAt = (ts: number | null) => {
      if (ts !== null && ts > now) {
        if (earliestRetryAt === null || ts < earliestRetryAt) {
          earliestRetryAt = ts;
        }
      }
    };

    const eligible: ResolvedCandidate[] = [];
    for (const item of policyMembers) {
      const m = item.member;
      if (m.circuit_open_until !== null && m.circuit_open_until > now) {
        trackRetryAt(m.circuit_open_until);
        continue;
      }
      const provCreds = credsByProvider.get(m.provider_id) ?? [];
      for (const cred of provCreds) {
        if (cred.health_status === 'invalid') continue;
        if (cred.cooldown_until !== null && cred.cooldown_until > now) {
          trackRetryAt(cred.cooldown_until);
          continue;
        }
        eligible.push({
          member: m,
          credential: cred,
          adapter: item.adapter,
          modelCapabilities: item.caps,
          modelMetadata: item.metadata,
        });
      }
    }

    if (eligible.length === 0) {
      const retryAfterSeconds =
        earliestRetryAt !== null ? Math.max(1, Math.ceil((earliestRetryAt - now) / 1000)) : undefined;
      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        message: 'All compatible free providers/credentials are temporarily unavailable or cooling down.',
        type: 'api_error',
        retryable: true,
        model: req.model,
        retryAfterSeconds,
      });
    }

    // 4. Deduplicate for "auto" across shared/pinned groups
    const deduped =
      req.model === 'auto' ? this.dedupeAutoCandidates(eligible) : eligible;

    // 5. Sort by selection strategy
    return this.sortCandidates(deduped, policy.selection_strategy, req.model, now);
  }

  private findMissingCapabilities(
    req: ValidatedChatRequest,
    adapter: ProviderAdapter,
    caps: ModelCapabilities,
    floor: GroupRequiredCapabilities,
    maxOutputTokens: number | null,
  ): string[] {
    const missing = new Set<string>(checkModelSatisfiesGroupFloor(caps, floor));

    if (!adapter.capabilities.textChat || !caps.text_chat) {
      missing.add('text_chat');
    }

    if (req.stream) {
      if (!adapter.capabilities.streaming || !caps.streaming) {
        missing.add('streaming');
      }
    }

    for (const msg of req.messages) {
      if (!adapter.capabilities.roles[msg.role]) {
        missing.add(`role:${msg.role}`);
      } else if (caps.roles && caps.roles[msg.role] !== true) {
        missing.add(`role:${msg.role}`);
      }
    }

    const checkParam = (param: string, present: boolean) => {
      if (!present) return;
      if (adapter.capabilities.params[param] !== true || caps.params?.[param] !== true) {
        missing.add(param);
      }
    };

    checkParam('temperature', req.temperature !== undefined);
    checkParam('top_p', req.topP !== undefined);
    checkParam('max_tokens', req.maxTokens !== undefined);
    checkParam('stop', req.stop !== undefined);
    checkParam('presence_penalty', req.presencePenalty !== undefined);
    checkParam('frequency_penalty', req.frequencyPenalty !== undefined);
    checkParam('seed', req.seed !== undefined);
    checkParam('user', req.user !== undefined);

    if (req.maxTokens !== undefined) {
      if (maxOutputTokens === null || req.maxTokens > maxOutputTokens) {
        missing.add('max_output_tokens');
      }
    }

    return [...missing];
  }

  private dedupeAutoCandidates(candidates: ResolvedCandidate[]): ResolvedCandidate[] {
    const seen = new Set<string>();
    const out: ResolvedCandidate[] = [];
    for (const c of candidates) {
      const key = `${c.member.provider_id}::${c.member.upstream_model_id}::${c.credential.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  }

  private async sortCandidates(
    candidates: ResolvedCandidate[],
    strategy: SelectionStrategy,
    modelTarget: string,
    now: number,
  ): Promise<ResolvedCandidate[]> {
    const baseTieBreak = (a: ResolvedCandidate, b: ResolvedCandidate): number => {
      if (a.member.priority !== b.member.priority) return a.member.priority - b.member.priority;
      if (a.member.provider_id !== b.member.provider_id) {
        return a.member.provider_id.localeCompare(b.member.provider_id);
      }
      if (a.member.model_row_id !== b.member.model_row_id) {
        return a.member.model_row_id.localeCompare(b.member.model_row_id);
      }
      return a.credential.id.localeCompare(b.credential.id);
    };

    if (strategy === 'priority') {
      return [...candidates].sort((a, b) => {
        if (a.member.priority !== b.member.priority) return a.member.priority - b.member.priority;
        if (a.member.provider_id === b.member.provider_id) {
          const aUsed = a.credential.last_used_at;
          const bUsed = b.credential.last_used_at;
          if (aUsed === null && bUsed !== null) return -1;
          if (aUsed !== null && bUsed === null) return 1;
          if (aUsed !== null && bUsed !== null && aUsed !== bUsed) return aUsed - bUsed;
        }
        return baseTieBreak(a, b);
      });
    }

    if (strategy === 'least_recently_used') {
      return [...candidates].sort((a, b) => {
        const aUsed = a.credential.last_used_at;
        const bUsed = b.credential.last_used_at;
        if (aUsed === null && bUsed !== null) return -1;
        if (aUsed !== null && bUsed === null) return 1;
        if (aUsed !== null && bUsed !== null && aUsed !== bUsed) return aUsed - bUsed;
        return baseTieBreak(a, b);
      });
    }

    if (strategy === 'least_observed_usage') {
      const counts = await this.usageRepo.getTodayObservedUsageByCredential(utcDateString(now));
      return [...candidates].sort((a, b) => {
        const aCnt = counts.get(a.credential.id) ?? 0;
        const bCnt = counts.get(b.credential.id) ?? 0;
        if (aCnt !== bCnt) return aCnt - bCnt;
        return baseTieBreak(a, b);
      });
    }

    // round_robin
    const sorted = [...candidates].sort(baseTieBreak);
    if (sorted.length <= 1) return sorted;
    const index = await this.routingRepo.nextRoundRobinIndex(`rr:${modelTarget}`, now);
    const offset = (index - 1) % sorted.length;
    return [...sorted.slice(offset), ...sorted.slice(0, offset)];
  }
}
