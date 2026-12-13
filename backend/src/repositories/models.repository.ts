import type { AdapterType, AuthType, CostClass, EligibilityMode, HealthStatus } from '../types';

export interface ModelRow {
  id: string;
  provider_id: string;
  group_id: string;
  upstream_model_id: string;
  display_name: string;
  cost_class: CostClass;
  enabled: number;
  eligibility_mode: EligibilityMode;
  capabilities_json: string;
  context_length: number | null;
  max_output_tokens: number | null;
  metadata_json: string;
  created_at: number;
  updated_at: number;
}

export interface CandidateModelRow {
  model_row_id: string;
  upstream_model_id: string;
  cost_class: CostClass;
  eligibility_mode: EligibilityMode;
  capabilities_json: string;
  max_output_tokens: number | null;
  context_length: number | null;
  metadata_json: string;
  group_id: string;
  public_id: string;
  required_capabilities_json: string;
  provider_id: string;
  provider_name: string;
  base_url: string;
  adapter_type: AdapterType;
  auth_type: AuthType;
  auth_header_name: string | null;
  request_path: string | null;
  extra_headers_json: string;
  priority: number;
  timeout_ms: number;
  fallback_enabled: number;
  provider_health_status: HealthStatus;
  provider_consecutive_failures: number;
  circuit_open_until: number | null;
}

export class ModelsRepository {
  constructor(private readonly db: D1Database) {}

  async list(filters?: { providerId?: string; groupId?: string }): Promise<ModelRow[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.providerId) {
      clauses.push('provider_id = ?');
      params.push(filters.providerId);
    }
    if (filters?.groupId) {
      clauses.push('group_id = ?');
      params.push(filters.groupId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db
      .prepare(`SELECT * FROM models ${where} ORDER BY display_name ASC, id ASC`)
      .bind(...params)
      .all<ModelRow>();
    return res.results;
  }

  async findById(id: string): Promise<ModelRow | null> {
    return this.db.prepare('SELECT * FROM models WHERE id = ?').bind(id).first<ModelRow>();
  }

  async findDuplicateInGroup(
    groupId: string,
    providerId: string,
    upstreamModelId: string,
  ): Promise<ModelRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM models
         WHERE group_id = ? AND provider_id = ? AND upstream_model_id = ?`,
      )
      .bind(groupId, providerId, upstreamModelId)
      .first<ModelRow>();
  }

  async listEligibleAccountIds(modelId: string): Promise<string[]> {
    const res = await this.db
      .prepare('SELECT account_id FROM model_account_eligibility WHERE model_id = ? ORDER BY account_id ASC')
      .bind(modelId)
      .all<{ account_id: string }>();
    return res.results.map((r) => r.account_id);
  }

  async listEligibleAccountIdsByModels(modelIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (modelIds.length === 0) return map;
    const placeholders = modelIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(
        `SELECT model_id, account_id
         FROM model_account_eligibility
         WHERE model_id IN (${placeholders})
         ORDER BY account_id ASC`,
      )
      .bind(...modelIds)
      .all<{ model_id: string; account_id: string }>();
    for (const r of res.results) {
      const list = map.get(r.model_id) ?? [];
      list.push(r.account_id);
      map.set(r.model_id, list);
    }
    return map;
  }

  async create(row: ModelRow, eligibleAccountIds: string[] = []): Promise<void> {
    if (row.eligibility_mode === 'all_accounts') {
      await this.db
        .prepare(
          `INSERT INTO models (
            id, provider_id, group_id, upstream_model_id, display_name, cost_class,
            enabled, eligibility_mode, capabilities_json, context_length, max_output_tokens, metadata_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'all_accounts', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.provider_id,
          row.group_id,
          row.upstream_model_id,
          row.display_name,
          row.cost_class,
          row.enabled,
          row.capabilities_json,
          row.context_length,
          row.max_output_tokens,
          row.metadata_json,
          row.created_at,
          row.updated_at,
        )
        .run();
      return;
    }

    // Trigger-safe atomic creation sequence: insert 'all_accounts' -> insert eligibility -> flip 'selected_accounts'
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO models (
            id, provider_id, group_id, upstream_model_id, display_name, cost_class,
            enabled, eligibility_mode, capabilities_json, context_length, max_output_tokens, metadata_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'all_accounts', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.provider_id,
          row.group_id,
          row.upstream_model_id,
          row.display_name,
          row.cost_class,
          row.enabled,
          row.capabilities_json,
          row.context_length,
          row.max_output_tokens,
          row.metadata_json,
          row.created_at,
          row.updated_at,
        ),
    ];
    for (const accountId of eligibleAccountIds) {
      stmts.push(
        this.db
          .prepare(
            'INSERT OR IGNORE INTO model_account_eligibility (model_id, account_id, created_at) VALUES (?, ?, ?)',
          )
          .bind(row.id, accountId, row.created_at),
      );
    }
    stmts.push(
      this.db
        .prepare("UPDATE models SET eligibility_mode = 'selected_accounts', updated_at = ? WHERE id = ?")
        .bind(row.updated_at, row.id),
    );
    await this.db.batch(stmts);
  }

  prepareReplaceEligibilityStatements(
    modelId: string,
    mode: EligibilityMode,
    eligibleAccountIds: string[],
    now: number,
  ): D1PreparedStatement[] {
    const stmts: D1PreparedStatement[] = [];
    if (mode === 'all_accounts') {
      stmts.push(
        this.db
          .prepare("UPDATE models SET eligibility_mode = 'all_accounts', updated_at = ? WHERE id = ?")
          .bind(now, modelId),
      );
      stmts.push(
        this.db.prepare('DELETE FROM model_account_eligibility WHERE model_id = ?').bind(modelId),
      );
      return stmts;
    }

    for (const accountId of eligibleAccountIds) {
      stmts.push(
        this.db
          .prepare(
            'INSERT OR IGNORE INTO model_account_eligibility (model_id, account_id, created_at) VALUES (?, ?, ?)',
          )
          .bind(modelId, accountId, now),
      );
    }
    if (eligibleAccountIds.length > 0) {
      const placeholders = eligibleAccountIds.map(() => '?').join(',');
      stmts.push(
        this.db
          .prepare(
            `DELETE FROM model_account_eligibility
             WHERE model_id = ? AND account_id NOT IN (${placeholders})`,
          )
          .bind(modelId, ...eligibleAccountIds),
      );
    } else {
      // Trigger trg_mae_no_empty_del / trg_models_selected_nonempty_upd will intentionally abort this invalid state
      stmts.push(
        this.db.prepare('DELETE FROM model_account_eligibility WHERE model_id = ?').bind(modelId),
      );
    }
    stmts.push(
      this.db
        .prepare("UPDATE models SET eligibility_mode = 'selected_accounts', updated_at = ? WHERE id = ?")
        .bind(now, modelId),
    );
    return stmts;
  }

  async updateEligibility(
    modelId: string,
    mode: EligibilityMode,
    eligibleAccountIds: string[],
    now: number,
  ): Promise<void> {
    const stmts = this.prepareReplaceEligibilityStatements(modelId, mode, eligibleAccountIds, now);
    await this.db.batch(stmts);
  }

  async update(
    id: string,
    patch: {
      group_id: string;
      upstream_model_id: string;
      display_name: string;
      cost_class: CostClass;
      enabled: number;
      eligibility_mode?: EligibilityMode;
      eligible_account_ids?: string[];
      capabilities_json: string;
      context_length: number | null;
      max_output_tokens: number | null;
      metadata_json: string;
      updated_at: number;
    },
  ): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE models SET
            group_id = ?, upstream_model_id = ?, display_name = ?, cost_class = ?,
            enabled = ?, capabilities_json = ?, context_length = ?, max_output_tokens = ?,
            metadata_json = ?, updated_at = ?
          WHERE id = ?`,
        )
        .bind(
          patch.group_id,
          patch.upstream_model_id,
          patch.display_name,
          patch.cost_class,
          patch.enabled,
          patch.capabilities_json,
          patch.context_length,
          patch.max_output_tokens,
          patch.metadata_json,
          patch.updated_at,
          id,
        ),
    ];

    if (patch.eligibility_mode !== undefined) {
      stmts.push(
        ...this.prepareReplaceEligibilityStatements(
          id,
          patch.eligibility_mode,
          patch.eligible_account_ids ?? [],
          patch.updated_at,
        ),
      );
    }

    if (stmts.length === 1) {
      await stmts[0]!.run();
    } else {
      await this.db.batch(stmts);
    }
  }

  async delete(id: string): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM models WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  /**
   * Returns ALL enabled members of enabled groups on enabled providers without pre-filtering
   * cost_class so routing can enforce 400 (capability) before 503 free_only before 503 health.
   */
  async listCandidateMembers(groupPublicIdOrAuto: string): Promise<CandidateModelRow[]> {
    const res = await this.db
      .prepare(
        `SELECT m.id AS model_row_id, m.upstream_model_id, m.cost_class, m.eligibility_mode, m.capabilities_json,
                m.max_output_tokens, m.context_length, m.metadata_json,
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
         ORDER BY p.priority ASC, g.public_id ASC, m.id ASC`,
      )
      .bind(groupPublicIdOrAuto, groupPublicIdOrAuto)
      .all<CandidateModelRow>();
    return res.results;
  }

  async getCounts(): Promise<{ total: number; enabled: number }> {
    const rows = await this.list();
    let enabled = 0;
    for (const r of rows) {
      if (r.enabled === 1) enabled += 1;
    }
    return { total: rows.length, enabled };
  }
}
