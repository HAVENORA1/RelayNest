import type { Env } from '../types';
import { ProvidersRepository } from '../repositories/providers.repository';
import { FallbackGroupsRepository } from '../repositories/fallback-groups.repository';
import { ModelsRepository } from '../repositories/models.repository';
import { RoutingRepository } from '../repositories/routing.repository';
import { SettingsRepository } from '../repositories/settings.repository';
import { KeysRepository } from '../repositories/keys.repository';
import { AuditService } from './audit.service';
import { checkModelSatisfiesGroupFloor, parseCapabilities } from './fallback-group.service';
import { invalidatePublicModelsCache } from './cache';
import {
  BackupImportSchema,
  GenericHttpMappingSchema,
  parseStrictBody,
} from '../schemas/admin.schema';
import type { GroupRequiredCapabilities, ModelCapabilities } from '../types';
import { SettingsService, type PlatformLimitSetting } from './settings.service';
import { RelayNestError } from '../utils/errors';
import { validateExtraHeaders, validateProviderUrl } from '../utils/ssrf';
import { nowMs } from '../utils/time';

export interface BackupImportOptions {
  allowAllowlistChange?: boolean;
}

export class BackupService {
  private readonly settingsService: SettingsService;

  constructor(
    private readonly db: D1Database,
    private readonly providersRepo: ProvidersRepository,
    private readonly groupsRepo: FallbackGroupsRepository,
    private readonly modelsRepo: ModelsRepository,
    private readonly routingRepo: RoutingRepository,
    private readonly settingsRepo: SettingsRepository,
    private readonly keysRepo: KeysRepository,
    private readonly auditService: AuditService,
    private readonly env: Env,
    settingsService?: SettingsService,
  ) {
    this.settingsService = settingsService ?? new SettingsService(settingsRepo);
  }

  /** Exports non-secret configuration ONLY (never provider secrets or key hashes). */
  async exportNonSecret(): Promise<Record<string, unknown>> {
    const [providers, groups, models, policy, settings, keys] = await Promise.all([
      this.providersRepo.list(),
      this.groupsRepo.list(),
      this.modelsRepo.list(),
      this.routingRepo.getActivePolicy(),
      this.settingsRepo.listAll(),
      this.keysRepo.list(),
    ]);

    const settingsObj: Record<string, unknown> = {};
    for (const s of settings) {
      try {
        settingsObj[s.key] = JSON.parse(s.value_json);
      } catch {
        settingsObj[s.key] = s.value_json;
      }
    }

    return {
      schema_version: 1,
      exported_at: nowMs(),
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        base_url: p.base_url,
        adapter_type: p.adapter_type,
        auth_type: p.auth_type,
        auth_header_name: p.auth_header_name,
        request_path: p.request_path,
        extra_headers_json: p.extra_headers_json,
        enabled: p.enabled,
        priority: p.priority,
        timeout_ms: p.timeout_ms,
        fallback_enabled: p.fallback_enabled,
      })),
      fallback_groups: groups.map((g) => ({
        id: g.id,
        public_id: g.public_id,
        display_name: g.display_name,
        required_capabilities_json: g.required_capabilities_json,
        notes: g.notes,
        enabled: g.enabled,
      })),
      models: models.map((m) => ({
        id: m.id,
        provider_id: m.provider_id,
        group_id: m.group_id,
        upstream_model_id: m.upstream_model_id,
        display_name: m.display_name,
        cost_class: m.cost_class,
        enabled: m.enabled,
        capabilities_json: m.capabilities_json,
        context_length: m.context_length,
        max_output_tokens: m.max_output_tokens,
        metadata_json: m.metadata_json,
      })),
      routing_policy: policy
        ? {
            selection_strategy: policy.selection_strategy,
            free_only: policy.free_only === 1,
            auto_routing_enabled: policy.auto_routing_enabled === 1,
            max_total_attempts: policy.max_total_attempts,
            max_per_provider_attempts: policy.max_per_provider_attempts,
            request_timeout_ms: policy.request_timeout_ms,
            cooldown_seconds: policy.cooldown_seconds,
            circuit_failure_threshold: policy.circuit_failure_threshold,
            circuit_window_seconds: policy.circuit_window_seconds,
            circuit_cooldown_seconds: policy.circuit_cooldown_seconds,
          }
        : undefined,
      settings: settingsObj,
      gateway_client_labels: keys.map((k) => ({
        id: k.id,
        label: k.label,
        key_prefix: k.key_prefix,
        key_last4: k.key_last4,
        enabled: k.enabled === 1,
        rate_limit_per_min: k.rate_limit_per_min,
      })),
    };
  }

  async importNonSecret(
    raw: unknown,
    dryRun: boolean,
    options: BackupImportOptions = {},
  ): Promise<Record<string, unknown>> {
    const data = parseStrictBody(BackupImportSchema, raw);

    // Validate all imported settings first (runs in both dry-run and actual import)
    if (data.settings) {
      for (const [k, v] of Object.entries(data.settings)) {
        await this.settingsService.validateSettingValue(k, v, {
          overrides: data.settings,
          allowBackupKeys: true,
        });
      }
    }

    // Enforce trust boundary on security.provider_host_allowlist:
    // never let an unapproved backup silently replace the active security allowlist.
    const currentAllowlist = await this.settingsRepo.getJson<string[]>(
      'security.provider_host_allowlist',
      [],
    );
    const normalizeAllowlist = (list: string[]): string[] =>
      list.map((s) => s.trim().toLowerCase()).sort();
    const hasImportedAllowlist =
      data.settings !== undefined &&
      Object.prototype.hasOwnProperty.call(data.settings, 'security.provider_host_allowlist');
    const importedAllowlist = hasImportedAllowlist
      ? (data.settings!['security.provider_host_allowlist'] as string[])
      : undefined;
    const allowlistChanged =
      importedAllowlist !== undefined &&
      JSON.stringify(normalizeAllowlist(importedAllowlist)) !==
        JSON.stringify(normalizeAllowlist(currentAllowlist));

    if (allowlistChanged && options.allowAllowlistChange !== true) {
      throw new RelayNestError({
        httpStatus: 403,
        code: 'forbidden',
        message:
          'Backup payload modifies security.provider_host_allowlist. Explicit authorization (allow_allowlist_change=true) is required.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'settings.security.provider_host_allowlist',
      });
    }

    const hostAllowlist =
      allowlistChanged && options.allowAllowlistChange === true && importedAllowlist
        ? importedAllowlist
        : currentAllowlist;

    // Validate provider URLs, headers, auth_header_name, request_path, and detect duplicates
    const providerIds = new Set<string>();
    const providerNames = new Set<string>();
    const importedProvidersMap = new Map<string, NonNullable<typeof data.providers>[number]>();
    for (const p of data.providers ?? []) {
      validateProviderUrl(p.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist });
      if (p.auth_type === 'custom_header' && (!p.auth_header_name || p.auth_header_name.trim() === '')) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Provider "${p.name}" requires auth_header_name for custom_header auth.`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (p.request_path !== undefined && p.request_path !== null && !p.request_path.startsWith('/')) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Provider "${p.name}" request_path must start with "/".`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (p.extra_headers_json) {
        let parsedHeaders: unknown;
        try {
          parsedHeaders = JSON.parse(p.extra_headers_json);
        } catch {
          throw new RelayNestError({
            httpStatus: 422,
            code: 'validation_failed',
            message: `Provider "${p.name}" has invalid extra_headers_json.`,
            type: 'invalid_request_error',
            retryable: false,
          });
        }
        if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
          throw new RelayNestError({
            httpStatus: 422,
            code: 'validation_failed',
            message: `Provider "${p.name}" extra_headers_json must be a JSON object.`,
            type: 'invalid_request_error',
            retryable: false,
          });
        }
        validateExtraHeaders(parsedHeaders as Record<string, string>);
      }
      if (providerIds.has(p.id) || providerNames.has(p.name.toLowerCase())) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Duplicate provider in backup payload: ${p.name}`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      providerIds.add(p.id);
      providerNames.add(p.name.toLowerCase());
      importedProvidersMap.set(p.id, p);
    }

    const groupIds = new Set<string>();
    const groupPublicIds = new Set<string>();
    const importedGroupsMap = new Map<string, NonNullable<typeof data.fallback_groups>[number]>();
    for (const g of data.fallback_groups ?? []) {
      if (groupIds.has(g.id) || groupPublicIds.has(g.public_id)) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Duplicate fallback group in backup payload: ${g.public_id}`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      groupIds.add(g.id);
      groupPublicIds.add(g.public_id);
      importedGroupsMap.set(g.id, g);
    }

    // Resolve existing DB providers/groups for foreign-key & capability verification (including dryRun)
    const [existingProviders, existingGroups] = await Promise.all([
      this.providersRepo.list(),
      this.groupsRepo.list(),
    ]);
    const existingProvMap = new Map(existingProviders.map((p) => [p.id, p]));
    const existingGrpMap = new Map(existingGroups.map((g) => [g.id, g]));

    const modelCompositeKeys = new Set<string>();
    for (const m of data.models ?? []) {
      const comp = `${m.group_id}::${m.provider_id}::${m.upstream_model_id}`;
      if (modelCompositeKeys.has(comp)) {
        throw new RelayNestError({
          httpStatus: 409,
          code: 'conflict',
          message: `Duplicate model mapping in backup payload: ${m.upstream_model_id}`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      modelCompositeKeys.add(comp);

      const targetProvider = importedProvidersMap.get(m.provider_id) ?? existingProvMap.get(m.provider_id);
      const targetGroup = importedGroupsMap.get(m.group_id) ?? existingGrpMap.get(m.group_id);
      if (!targetProvider) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Model "${m.upstream_model_id}" references missing provider "${m.provider_id}".`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }
      if (!targetGroup) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Model "${m.upstream_model_id}" references missing fallback group "${m.group_id}".`,
          type: 'invalid_request_error',
          retryable: false,
        });
      }

      const caps = parseCapabilities<ModelCapabilities>(m.capabilities_json, {
        text_chat: false,
        streaming: false,
        params: {},
      });
      const floor = parseCapabilities<GroupRequiredCapabilities>(targetGroup.required_capabilities_json, {
        text_chat: true,
      });
      if (m.enabled === 1) {
        const missing = checkModelSatisfiesGroupFloor(caps, floor);
        if (missing.length > 0) {
          throw new RelayNestError({
            httpStatus: 422,
            code: 'validation_failed',
            message: `Model "${m.upstream_model_id}" does not satisfy group capability floor (${missing.join(', ')}).`,
            type: 'invalid_request_error',
            retryable: false,
            missingFeatures: missing,
          });
        }
      }

      const meta = parseCapabilities<Record<string, unknown>>(m.metadata_json ?? '{}', {});
      if (targetProvider.adapter_type === 'generic_http' || meta.generic_http !== undefined) {
        if (!meta.generic_http) {
          throw new RelayNestError({
            httpStatus: 422,
            code: 'validation_failed',
            message: `generic_http model "${m.upstream_model_id}" requires metadata_json.generic_http.`,
            type: 'invalid_request_error',
            retryable: false,
          });
        }
        parseStrictBody(GenericHttpMappingSchema, meta.generic_http);
      }
    }

    // Platform cap on routing_policy (settings already validated above)
    const platformCapSetting =
      (data.settings?.['platform.max_request_duration_ms'] as PlatformLimitSetting | undefined) ??
      (await this.settingsRepo.getJson<PlatformLimitSetting | null>('platform.max_request_duration_ms', null));
    if (
      data.routing_policy?.request_timeout_ms !== undefined &&
      platformCapSetting?.verified &&
      typeof platformCapSetting.value === 'number' &&
      data.routing_policy.request_timeout_ms > platformCapSetting.value
    ) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: `Imported routing_policy.request_timeout_ms (${data.routing_policy.request_timeout_ms}) exceeds verified platform cap (${platformCapSetting.value}).`,
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const summary = {
      dry_run: dryRun,
      providers_count: data.providers?.length ?? 0,
      fallback_groups_count: data.fallback_groups?.length ?? 0,
      models_count: data.models?.length ?? 0,
      has_routing_policy: Boolean(data.routing_policy),
      settings_count: data.settings ? Object.keys(data.settings).length : 0,
    };

    if (dryRun) {
      return summary;
    }

    const now = nowMs();
    const statements: D1PreparedStatement[] = [];

    for (const p of data.providers ?? []) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO providers (
              id, name, base_url, adapter_type, auth_type, auth_header_name, request_path,
              extra_headers_json, enabled, priority, timeout_ms, fallback_enabled,
              health_status, consecutive_failures, circuit_open_until, last_error_code,
              last_health_check_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 0, NULL, NULL, NULL, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name, base_url = excluded.base_url,
              adapter_type = excluded.adapter_type, auth_type = excluded.auth_type,
              auth_header_name = excluded.auth_header_name, request_path = excluded.request_path,
              extra_headers_json = excluded.extra_headers_json, enabled = excluded.enabled,
              priority = excluded.priority, timeout_ms = excluded.timeout_ms,
              fallback_enabled = excluded.fallback_enabled, updated_at = excluded.updated_at`,
          )
          .bind(
            p.id,
            p.name,
            p.base_url,
            p.adapter_type,
            p.auth_type,
            p.auth_header_name ?? null,
            p.request_path ?? null,
            p.extra_headers_json ?? '{}',
            p.enabled,
            p.priority,
            p.timeout_ms,
            p.fallback_enabled,
            now,
            now,
          ),
      );
    }

    for (const g of data.fallback_groups ?? []) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO fallback_groups (
              id, public_id, display_name, required_capabilities_json, notes, enabled, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              public_id = excluded.public_id, display_name = excluded.display_name,
              required_capabilities_json = excluded.required_capabilities_json,
              notes = excluded.notes, enabled = excluded.enabled, updated_at = excluded.updated_at`,
          )
          .bind(g.id, g.public_id, g.display_name, g.required_capabilities_json, g.notes ?? null, g.enabled, now, now),
      );
    }

    for (const m of data.models ?? []) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO models (
              id, provider_id, group_id, upstream_model_id, display_name, cost_class,
              enabled, capabilities_json, context_length, max_output_tokens, metadata_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              provider_id = excluded.provider_id, group_id = excluded.group_id,
              upstream_model_id = excluded.upstream_model_id, display_name = excluded.display_name,
              cost_class = excluded.cost_class, enabled = excluded.enabled,
              capabilities_json = excluded.capabilities_json, context_length = excluded.context_length,
              max_output_tokens = excluded.max_output_tokens, metadata_json = excluded.metadata_json,
              updated_at = excluded.updated_at`,
          )
          .bind(
            m.id,
            m.provider_id,
            m.group_id,
            m.upstream_model_id,
            m.display_name,
            m.cost_class,
            m.enabled,
            m.capabilities_json,
            m.context_length ?? null,
            m.max_output_tokens ?? null,
            m.metadata_json ?? '{}',
            now,
            now,
          ),
      );
    }

    if (data.settings) {
      for (const [k, v] of Object.entries(data.settings)) {
        if (k === 'backup.schema_version') continue;
        statements.push(
          this.db
            .prepare(
              `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
            )
            .bind(k, JSON.stringify(v), now),
        );
      }
    }

    if (data.routing_policy) {
      const curPolicy = await this.routingRepo.getActivePolicy();
      if (curPolicy) {
        const rp = data.routing_policy;
        statements.push(
          this.db
            .prepare(
              `UPDATE routing_policies SET
                selection_strategy = ?, free_only = ?, auto_routing_enabled = ?,
                max_total_attempts = ?, max_per_provider_attempts = ?, request_timeout_ms = ?,
                cooldown_seconds = ?, circuit_failure_threshold = ?, circuit_window_seconds = ?,
                circuit_cooldown_seconds = ?, retry_policy_json = ?, updated_at = ?
              WHERE id = ?`,
            )
            .bind(
              rp.selection_strategy ?? curPolicy.selection_strategy,
              rp.free_only !== undefined ? (rp.free_only ? 1 : 0) : curPolicy.free_only,
              rp.auto_routing_enabled !== undefined ? (rp.auto_routing_enabled ? 1 : 0) : curPolicy.auto_routing_enabled,
              rp.max_total_attempts ?? curPolicy.max_total_attempts,
              rp.max_per_provider_attempts ?? curPolicy.max_per_provider_attempts,
              rp.request_timeout_ms ?? curPolicy.request_timeout_ms,
              rp.cooldown_seconds ?? curPolicy.cooldown_seconds,
              rp.circuit_failure_threshold ?? curPolicy.circuit_failure_threshold,
              rp.circuit_window_seconds ?? curPolicy.circuit_window_seconds,
              rp.circuit_cooldown_seconds ?? curPolicy.circuit_cooldown_seconds,
              curPolicy.retry_policy_json,
              now,
              curPolicy.id,
            ),
        );
      }
    }

    if (statements.length > 0) {
      await this.db.batch(statements);
    }

    await invalidatePublicModelsCache(this.env.KV);
    await this.auditService.record('backup.import', 'backup', null, summary);

    return summary;
  }
}
