import type { Env, GroupRequiredCapabilities, ModelCapabilities, SelectionStrategy } from '../types';
import type { ProviderAdapter } from '../adapters/adapter.interface';
import { resolveAdapter } from '../adapters';
import { RoutingRepository, type RoutingPolicyRow } from '../repositories/routing.repository';
import { ModelsRepository, type CandidateModelRow } from '../repositories/models.repository';
import { FallbackGroupsRepository, type FallbackGroupRow } from '../repositories/fallback-groups.repository';
import { AccountsRepository, type AccountRow } from '../repositories/accounts.repository';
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
  account: AccountRow;
  credential: CredentialRow;
  requiresHalfOpenProbe: boolean;
  adapter: ProviderAdapter;
  modelCapabilities: ModelCapabilities;
  modelMetadata: Record<string, unknown>;
}

const CANDIDATE_MEMBERS_SQL = `SELECT m.id AS model_row_id, m.upstream_model_id, m.cost_class, m.eligibility_mode,
        m.capabilities_json, m.max_output_tokens, m.context_length, m.metadata_json,
        g.id AS group_id, g.public_id, g.required_capabilities_json,
        p.id AS provider_id, p.name AS provider_name, p.base_url, p.adapter_type,
        p.auth_type, p.auth_header_name, p.request_path, p.extra_headers_json,
        p.priority, p.timeout_ms, p.fallback_enabled,
        p.health_status AS provider_health_status,
        p.consecutive_failures AS provider_consecutive_failures,
        p.circuit_open_until
 FROM models m
 JOIN fallback_groups g ON g.id = m.group_id
 JOIN providers p ON p.id = m.provider_id
 WHERE g.enabled = 1 AND m.enabled = 1 AND p.enabled = 1
   AND (? = 'auto' OR g.public_id = ?)
 ORDER BY p.priority ASC, g.public_id ASC, m.id ASC`;

export class RoutingService {
  constructor(
    private readonly routingRepo: RoutingRepository,
    private readonly modelsRepo: ModelsRepository,
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly accountsRepo: AccountsRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly usageRepo: UsageRepository,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
    private readonly env: Env,
    private readonly db: D1Database = env.DB,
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
      max_per_provider_attempts: input.max_per_provider_attempts,
      request_timeout_ms: input.request_timeout_ms,
    });

    return this.getActivePolicy();
  }

  /**
   * Lists public models for GET /v1/models with KV read-through cache and single-batch D1 load.
   * Uses the exact same configured Account + Credential + Model Eligibility predicate as gateway routing:
   * only advertises groups that have >= 1 enabled non-invalid Account matching model eligibility
   * with >= 1 enabled non-invalid Credential.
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

    const batchRes = await this.db.batch([
      this.db.prepare(
        'SELECT * FROM routing_policies WHERE is_active = 1 ORDER BY updated_at DESC, id ASC LIMIT 1',
      ),
      this.db.prepare(CANDIDATE_MEMBERS_SQL).bind('auto', 'auto'),
      this.db.prepare('SELECT * FROM fallback_groups ORDER BY display_name ASC, id ASC'),
      this.db.prepare(
        `SELECT * FROM accounts
         WHERE enabled = 1 AND health_status != 'invalid'
         ORDER BY priority ASC, label ASC, id ASC`,
      ),
      this.db.prepare(
        `SELECT model_id, account_id FROM model_account_eligibility ORDER BY account_id ASC`,
      ),
      this.db.prepare(
        `SELECT * FROM credentials
         WHERE enabled = 1 AND health_status != 'invalid'
         ORDER BY created_at ASC, id ASC`,
      ),
    ]);

    const policy = (batchRes[0]?.results?.[0] as RoutingPolicyRow | undefined) ?? null;
    if (!policy) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'No active routing policy configured.',
        type: 'api_error',
        retryable: true,
      });
    }
    const members = (batchRes[1]?.results ?? []) as CandidateModelRow[];
    const groups = (batchRes[2]?.results ?? []) as FallbackGroupRow[];
    const accounts = (batchRes[3]?.results ?? []) as AccountRow[];
    const maeRows = (batchRes[4]?.results ?? []) as Array<{ model_id: string; account_id: string }>;
    const creds = (batchRes[5]?.results ?? []) as CredentialRow[];

    const groupCreatedMap = new Map<string, number>();
    for (const g of groups) {
      groupCreatedMap.set(g.public_id, Math.floor(g.created_at / 1000));
    }

    const usableAccountIds = new Set<string>(creds.map((c) => c.account_id));
    const configuredAccountsByProvider = new Map<string, AccountRow[]>();
    for (const acct of accounts) {
      if (!usableAccountIds.has(acct.id)) continue;
      const list = configuredAccountsByProvider.get(acct.provider_id) ?? [];
      list.push(acct);
      configuredAccountsByProvider.set(acct.provider_id, list);
    }

    const eligibleMap = new Map<string, Set<string>>();
    for (const row of maeRows) {
      let set = eligibleMap.get(row.model_id);
      if (!set) {
        set = new Set<string>();
        eligibleMap.set(row.model_id, set);
      }
      set.add(row.account_id);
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

      const providerAccts = configuredAccountsByProvider.get(m.provider_id) ?? [];
      const modelEligibleSet =
        m.eligibility_mode === 'selected_accounts' ? (eligibleMap.get(m.model_row_id) ?? null) : null;
      const hasConfiguredAccount = providerAccts.some(
        (acct) => modelEligibleSet === null || modelEligibleSet.has(acct.id),
      );
      if (!hasConfiguredAccount) continue;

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
   * Resolves ordered compatible candidates for POST /v1/chat/completions using Account-first fairness
   * (`1` primary routing slot per unique account.id) and exact error precedence:
   * 0. Group/auto validation (404 / 400 auto_routing_disabled / 503 empty group)
   * 1. Capability compatibility (400 streaming_not_supported / no_compatible_candidate)
   * 2. Free-only policy (503 reason: "free_only")
   * 3. Provider circuit, Account eligibility/circuit/half-open lease & Credential health/cooldown (503)
   */
  async resolveCandidates(
    req: ValidatedChatRequest,
    policy: RoutingPolicyRow,
    now: number,
  ): Promise<ResolvedCandidate[]> {
    if (req.model === 'auto' && policy.auto_routing_enabled !== 1) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'auto_routing_disabled',
        message: 'Auto routing is disabled by policy. Specify a configured model id from /v1/models.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'model',
      });
    }

    // Batch 1 (1 D1 API call): Group check + candidate members
    const batch1Stmts: D1PreparedStatement[] = [
      this.db.prepare(CANDIDATE_MEMBERS_SQL).bind(req.model, req.model),
    ];
    if (req.model !== 'auto') {
      batch1Stmts.push(
        this.db.prepare('SELECT * FROM fallback_groups WHERE public_id = ?').bind(req.model),
      );
    }
    const batch1Res = await this.db.batch(batch1Stmts);
    const members = (batch1Res[0]?.results ?? []) as CandidateModelRow[];

    if (req.model !== 'auto') {
      const group = (batch1Res[1]?.results?.[0] as FallbackGroupRow | undefined) ?? null;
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

    // Batch 2 (1 D1 API call): Accounts + enabled credentials + model eligibility + optional LOU usage
    const providerIds = [...new Set(policyMembers.map((c) => c.member.provider_id))];
    const provPlaceholders = providerIds.map(() => '?').join(',');
    const selectedModelIds = [
      ...new Set(
        policyMembers
          .filter((c) => c.member.eligibility_mode === 'selected_accounts')
          .map((c) => c.member.model_row_id),
      ),
    ];
    const hasSelected = selectedModelIds.length > 0;
    const isLou = policy.selection_strategy === 'least_observed_usage';
    const dateStr = utcDateString(now);

    const batch2Stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `SELECT * FROM accounts
           WHERE provider_id IN (${provPlaceholders})
             AND enabled = 1
             AND health_status != 'invalid'
           ORDER BY priority ASC, label ASC, id ASC`,
        )
        .bind(...providerIds),
      this.db
        .prepare(
          `SELECT * FROM credentials
           WHERE provider_id IN (${provPlaceholders})
             AND enabled = 1
             AND health_status != 'invalid'
           ORDER BY last_used_at IS NOT NULL, last_used_at ASC, id ASC`,
        )
        .bind(...providerIds),
    ];

    const maeStmtIdx = hasSelected ? batch2Stmts.length : -1;
    if (hasSelected) {
      const modelPlaceholders = selectedModelIds.map(() => '?').join(',');
      batch2Stmts.push(
        this.db
          .prepare(
            `SELECT model_id, account_id
             FROM model_account_eligibility
             WHERE model_id IN (${modelPlaceholders})
             ORDER BY account_id ASC`,
          )
          .bind(...selectedModelIds),
      );
    }

    const louAcctStmtIdx = isLou ? batch2Stmts.length : -1;
    const louCredStmtIdx = isLou ? batch2Stmts.length + 1 : -1;
    if (isLou) {
      batch2Stmts.push(
        this.db
          .prepare(
            `SELECT account_id, COALESCE(SUM(attempts_count), 0) AS attempts_count
             FROM usage_daily
             WHERE date = ? AND account_id IS NOT NULL
             GROUP BY account_id`,
          )
          .bind(dateStr),
        this.db
          .prepare(
            `SELECT credential_id, COALESCE(SUM(attempts_count), 0) AS attempts_count
             FROM usage_daily
             WHERE date = ?
             GROUP BY credential_id`,
          )
          .bind(dateStr),
      );
    }

    const batch2Res = await this.db.batch(batch2Stmts);
    const activeAccounts = (batch2Res[0]?.results ?? []) as AccountRow[];
    const enabledCreds = (batch2Res[1]?.results ?? []) as CredentialRow[];

    const eligibleMap = new Map<string, Set<string>>();
    if (maeStmtIdx >= 0) {
      const maeRows = (batch2Res[maeStmtIdx]?.results ?? []) as Array<{
        model_id: string;
        account_id: string;
      }>;
      for (const row of maeRows) {
        let set = eligibleMap.get(row.model_id);
        if (!set) {
          set = new Set<string>();
          eligibleMap.set(row.model_id, set);
        }
        set.add(row.account_id);
      }
    }

    const todayAccountUsage = new Map<string, number>();
    const todayCredUsage = new Map<string, number>();
    if (isLou && louAcctStmtIdx >= 0 && louCredStmtIdx >= 0) {
      const acctUsageRows = (batch2Res[louAcctStmtIdx]?.results ?? []) as Array<{
        account_id: string;
        attempts_count: number;
      }>;
      for (const r of acctUsageRows) {
        todayAccountUsage.set(r.account_id, Number(r.attempts_count));
      }
      const credUsageRows = (batch2Res[louCredStmtIdx]?.results ?? []) as Array<{
        credential_id: string;
        attempts_count: number;
      }>;
      for (const r of credUsageRows) {
        todayCredUsage.set(r.credential_id, Number(r.attempts_count));
      }
    }

    const accountsByProvider = new Map<string, AccountRow[]>();
    for (const acct of activeAccounts) {
      const list = accountsByProvider.get(acct.provider_id) ?? [];
      list.push(acct);
      accountsByProvider.set(acct.provider_id, list);
    }

    const credsByAccount = new Map<string, CredentialRow[]>();
    for (const cred of enabledCreds) {
      const list = credsByAccount.get(cred.account_id) ?? [];
      list.push(cred);
      credsByAccount.set(cred.account_id, list);
    }

    // 3. Transient provider circuit, model eligibility, account circuit/half-open lease & cred cooldown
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

      const provAccounts = accountsByProvider.get(m.provider_id) ?? [];
      const modelAllowedSet =
        m.eligibility_mode === 'selected_accounts' ? (eligibleMap.get(m.model_row_id) ?? null) : null;

      for (const acct of provAccounts) {
        if (modelAllowedSet !== null && !modelAllowedSet.has(acct.id)) {
          continue;
        }

        let requiresHalfOpenProbe = false;
        if (acct.circuit_open_until !== null) {
          if (acct.circuit_open_until > now) {
            trackRetryAt(acct.circuit_open_until);
            continue;
          }
          // Cooldown expired: defer cleanly if another Worker already owns an active half-open lease
          if (
            acct.half_open_probe_token !== null &&
            acct.half_open_probe_expires_at !== null &&
            acct.half_open_probe_expires_at > now
          ) {
            trackRetryAt(Math.max(now + 1000, acct.half_open_probe_expires_at));
            continue;
          }
          requiresHalfOpenProbe = true;
        }

        const acctCreds = credsByAccount.get(acct.id) ?? [];
        for (const cred of acctCreds) {
          if (cred.cooldown_until !== null && cred.cooldown_until > now) {
            trackRetryAt(cred.cooldown_until);
            continue;
          }
          eligible.push({
            member: m,
            account: acct,
            credential: cred,
            requiresHalfOpenProbe,
            adapter: item.adapter,
            modelCapabilities: item.caps,
            modelMetadata: item.metadata,
          });
        }
      }
    }

    if (eligible.length === 0) {
      const retryAfterSeconds =
        earliestRetryAt !== null ? Math.max(1, Math.ceil((earliestRetryAt - now) / 1000)) : undefined;
      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        message: 'All compatible free providers/accounts/credentials are temporarily unavailable or cooling down.',
        type: 'api_error',
        retryable: true,
        model: req.model,
        retryAfterSeconds,
      });
    }

    // 4. Deduplicate for "auto" across shared/pinned groups by (provider, upstream_model, account, cred)
    const deduped = req.model === 'auto' ? this.dedupeAutoCandidates(eligible) : eligible;

    // 5. Account-first fairness ordering + wave emission
    return this.sortCandidatesAccountFirst(
      deduped,
      policy.selection_strategy,
      req.model,
      now,
      todayAccountUsage,
      todayCredUsage,
    );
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
      const key = `${c.member.provider_id}::${c.member.upstream_model_id}::${c.account.id}::${c.credential.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  }

  private async sortCandidatesAccountFirst(
    candidates: ResolvedCandidate[],
    strategy: SelectionStrategy,
    modelTarget: string,
    now: number,
    todayAccountUsage: Map<string, number>,
    todayCredUsage: Map<string, number>,
  ): Promise<ResolvedCandidate[]> {
    // Tier 1: Build 1 unique routing slot per unique account.id within modelTarget
    interface AccountSlot {
      account: AccountRow;
      providerPriority: number;
      tuples: ResolvedCandidate[];
    }
    const slotMap = new Map<string, AccountSlot>();
    for (const c of candidates) {
      let slot = slotMap.get(c.account.id);
      if (!slot) {
        slot = {
          account: c.account,
          providerPriority: c.member.priority,
          tuples: [c],
        };
        slotMap.set(c.account.id, slot);
      } else {
        if (c.member.priority < slot.providerPriority) {
          slot.providerPriority = c.member.priority;
        }
        slot.tuples.push(c);
      }
    }

    const compareNullsFirst = (a: number | null, b: number | null): number => {
      if (a === null && b !== null) return -1;
      if (a !== null && b === null) return 1;
      if (a !== null && b !== null && a !== b) return a - b;
      return 0;
    };

    const compareCanonicalSlot = (a: AccountSlot, b: AccountSlot): number => {
      if (a.providerPriority !== b.providerPriority) return a.providerPriority - b.providerPriority;
      if (a.account.priority !== b.account.priority) return a.account.priority - b.account.priority;
      return a.account.id.localeCompare(b.account.id);
    };

    let orderedSlots = [...slotMap.values()];
    if (strategy === 'priority') {
      orderedSlots.sort((a, b) => {
        if (a.providerPriority !== b.providerPriority) return a.providerPriority - b.providerPriority;
        if (a.account.priority !== b.account.priority) return a.account.priority - b.account.priority;
        const lru = compareNullsFirst(a.account.last_used_at, b.account.last_used_at);
        if (lru !== 0) return lru;
        return a.account.id.localeCompare(b.account.id);
      });
    } else if (strategy === 'least_recently_used') {
      orderedSlots.sort((a, b) => {
        const lru = compareNullsFirst(a.account.last_used_at, b.account.last_used_at);
        if (lru !== 0) return lru;
        return compareCanonicalSlot(a, b);
      });
    } else if (strategy === 'least_observed_usage') {
      orderedSlots.sort((a, b) => {
        const aCnt = todayAccountUsage.get(a.account.id) ?? 0;
        const bCnt = todayAccountUsage.get(b.account.id) ?? 0;
        if (aCnt !== bCnt) return aCnt - bCnt;
        const lru = compareNullsFirst(a.account.last_used_at, b.account.last_used_at);
        if (lru !== 0) return lru;
        return compareCanonicalSlot(a, b);
      });
    } else {
      // round_robin across unique Account slots (1/K primary chance regardless of model or cred count)
      orderedSlots.sort(compareCanonicalSlot);
      if (orderedSlots.length > 1) {
        const index = await this.routingRepo.nextRoundRobinIndex(`rr:${modelTarget}`, now);
        const offset = (index - 1) % orderedSlots.length;
        orderedSlots = [...orderedSlots.slice(offset), ...orderedSlots.slice(0, offset)];
      }
    }

    // Tier 2: Order models & credentials within each selected Account
    // Emit credential diversity first per model: [(m0, c0), (m0, c1), ..., (m1, c0), ...]
    const perAccountQueues: ResolvedCandidate[][] = orderedSlots.map((slot) => {
      const sortedTuples = [...slot.tuples].sort((a, b) => {
        if (a.member.model_row_id !== b.member.model_row_id) {
          return a.member.model_row_id.localeCompare(b.member.model_row_id);
        }
        if (strategy === 'least_observed_usage') {
          const aCnt = todayCredUsage.get(a.credential.id) ?? 0;
          const bCnt = todayCredUsage.get(b.credential.id) ?? 0;
          if (aCnt !== bCnt) return aCnt - bCnt;
        }
        const credLru = compareNullsFirst(a.credential.last_used_at, b.credential.last_used_at);
        if (credLru !== 0) return credLru;
        return a.credential.id.localeCompare(b.credential.id);
      });
      return sortedTuples;
    });

    // Tier 3: Wave emission across ordered Accounts
    const emitted: ResolvedCandidate[] = [];
    const maxLen = perAccountQueues.reduce((max, q) => Math.max(max, q.length), 0);
    for (let wave = 0; wave < maxLen; wave++) {
      for (const queue of perAccountQueues) {
        if (wave < queue.length) {
          emitted.push(queue[wave]!);
        }
      }
    }

    return emitted;
  }
}
