import type { SelectionStrategy } from '../types';

export interface RoutingPolicyRow {
  id: string;
  name: string;
  selection_strategy: SelectionStrategy;
  free_only: number;
  auto_routing_enabled: number;
  max_total_attempts: number;
  max_per_provider_attempts: number;
  request_timeout_ms: number;
  cooldown_seconds: number;
  circuit_failure_threshold: number;
  circuit_window_seconds: number;
  circuit_cooldown_seconds: number;
  retry_policy_json: string;
  is_active: number;
  created_at: number;
  updated_at: number;
}

export class RoutingRepository {
  constructor(private readonly db: D1Database) {}

  async getActivePolicy(): Promise<RoutingPolicyRow | null> {
    return this.db
      .prepare('SELECT * FROM routing_policies WHERE is_active = 1 ORDER BY updated_at DESC, id ASC LIMIT 1')
      .first<RoutingPolicyRow>();
  }

  async updatePolicy(
    id: string,
    patch: {
      selection_strategy: SelectionStrategy;
      free_only: number;
      auto_routing_enabled: number;
      max_total_attempts: number;
      max_per_provider_attempts: number;
      request_timeout_ms: number;
      cooldown_seconds: number;
      circuit_failure_threshold: number;
      circuit_window_seconds: number;
      circuit_cooldown_seconds: number;
      retry_policy_json: string;
      updated_at: number;
    },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE routing_policies SET
          selection_strategy = ?, free_only = ?, auto_routing_enabled = ?,
          max_total_attempts = ?, max_per_provider_attempts = ?, request_timeout_ms = ?,
          cooldown_seconds = ?, circuit_failure_threshold = ?, circuit_window_seconds = ?,
          circuit_cooldown_seconds = ?, retry_policy_json = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        patch.selection_strategy,
        patch.free_only,
        patch.auto_routing_enabled,
        patch.max_total_attempts,
        patch.max_per_provider_attempts,
        patch.request_timeout_ms,
        patch.cooldown_seconds,
        patch.circuit_failure_threshold,
        patch.circuit_window_seconds,
        patch.circuit_cooldown_seconds,
        patch.retry_policy_json,
        patch.updated_at,
        id,
      )
      .run();
  }

  async nextRoundRobinIndex(scope: string, now: number): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO rotation_state (scope, last_index, updated_at) VALUES (?, 1, ?)
         ON CONFLICT(scope) DO UPDATE SET
           last_index = last_index + 1,
           updated_at = excluded.updated_at
         RETURNING last_index`,
      )
      .bind(scope, now)
      .first<{ last_index: number }>();
    return Number(row?.last_index ?? 1);
  }
}
