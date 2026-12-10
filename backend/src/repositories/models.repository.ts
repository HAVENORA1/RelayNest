import type { AdapterType, AuthType, CostClass, HealthStatus } from '../types';

export interface ModelRow {
  id: string;
  provider_id: string;
  group_id: string;
  upstream_model_id: string;
  display_name: string;
  cost_class: CostClass;
  enabled: number;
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

  async create(row: ModelRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO models (
          id, provider_id, group_id, upstream_model_id, display_name, cost_class,
          enabled, capabilities_json, context_length, max_output_tokens, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  }

  async update(
    id: string,
    patch: {
      group_id: string;
      upstream_model_id: string;
      display_name: string;
      cost_class: CostClass;
      enabled: number;
      capabilities_json: string;
      context_length: number | null;
      max_output_tokens: number | null;
      metadata_json: string;
      updated_at: number;
    },
  ): Promise<void> {
    await this.db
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
      )
      .run();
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
        `SELECT m.id AS model_row_id, m.upstream_model_id, m.cost_class, m.capabilities_json,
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
