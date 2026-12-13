import type { AdapterType, AuthType, HealthStatus } from '../types';

export interface ProviderRow {
  id: string;
  name: string;
  base_url: string;
  adapter_type: AdapterType;
  auth_type: AuthType;
  auth_header_name: string | null;
  request_path: string | null;
  extra_headers_json: string;
  enabled: number;
  priority: number;
  timeout_ms: number;
  fallback_enabled: number;
  health_status: HealthStatus;
  consecutive_failures: number;
  circuit_open_until: number | null;
  last_error_code: string | null;
  last_health_check_at: number | null;
  last_failure_at?: number | null;
  created_at: number;
  updated_at: number;
}

export class ProvidersRepository {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<ProviderRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM providers ORDER BY priority ASC, name ASC, id ASC')
      .all<ProviderRow>();
    return res.results;
  }

  async findById(id: string): Promise<ProviderRow | null> {
    return this.db.prepare('SELECT * FROM providers WHERE id = ?').bind(id).first<ProviderRow>();
  }

  async findByName(name: string): Promise<ProviderRow | null> {
    return this.db
      .prepare('SELECT * FROM providers WHERE lower(name) = lower(?)')
      .bind(name)
      .first<ProviderRow>();
  }

  async create(row: Omit<ProviderRow, 'consecutive_failures' | 'circuit_open_until' | 'last_error_code' | 'last_health_check_at'>): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO providers (
          id, name, base_url, adapter_type, auth_type, auth_header_name,
          request_path, extra_headers_json, enabled, priority, timeout_ms,
          fallback_enabled, health_status, consecutive_failures, circuit_open_until,
          last_error_code, last_health_check_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        row.id,
        row.name,
        row.base_url,
        row.adapter_type,
        row.auth_type,
        row.auth_header_name,
        row.request_path,
        row.extra_headers_json,
        row.enabled,
        row.priority,
        row.timeout_ms,
        row.fallback_enabled,
        row.health_status,
        row.created_at,
        row.updated_at,
      )
      .run();
  }

  async update(
    id: string,
    patch: {
      name: string;
      base_url: string;
      adapter_type: AdapterType;
      auth_type: AuthType;
      auth_header_name: string | null;
      request_path: string | null;
      extra_headers_json: string;
      enabled: number;
      priority: number;
      timeout_ms: number;
      fallback_enabled: number;
      updated_at: number;
    },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE providers SET
          name = ?, base_url = ?, adapter_type = ?, auth_type = ?, auth_header_name = ?,
          request_path = ?, extra_headers_json = ?, enabled = ?, priority = ?, timeout_ms = ?,
          fallback_enabled = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        patch.name,
        patch.base_url,
        patch.adapter_type,
        patch.auth_type,
        patch.auth_header_name,
        patch.request_path,
        patch.extra_headers_json,
        patch.enabled,
        patch.priority,
        patch.timeout_ms,
        patch.fallback_enabled,
        patch.updated_at,
        id,
      )
      .run();
  }

  prepareRecordFailureAtomicStatement(
    id: string,
    input: {
      now: number;
      windowMs: number;
      threshold: number;
      circuitCooldownMs: number;
      maxCircuitCooldownMs: number;
      errorCode: string;
    },
  ): D1PreparedStatement {
    const doubleDuration = Math.min(input.maxCircuitCooldownMs, input.circuitCooldownMs * 2);
    const baseDuration = Math.min(input.maxCircuitCooldownMs, input.circuitCooldownMs);

    return this.db
      .prepare(
        `UPDATE providers
         SET
           consecutive_failures = CASE
             WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1
             ELSE consecutive_failures + 1
           END,
           last_failure_at = ?,
           last_error_code = ?,
           updated_at = ?,
           circuit_open_until = CASE
             WHEN circuit_open_until IS NOT NULL AND circuit_open_until <= ?
               THEN ? + ?
             WHEN (CASE WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1 ELSE consecutive_failures + 1 END) >= ?
               THEN ? + ?
             ELSE circuit_open_until
           END,
           health_status = CASE
             WHEN (circuit_open_until IS NOT NULL AND circuit_open_until <= ?)
               OR (CASE WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1 ELSE consecutive_failures + 1 END) >= ?
               THEN 'cooldown'
             ELSE 'degraded'
           END
         WHERE id = ?
         RETURNING consecutive_failures, circuit_open_until, health_status`,
      )
      .bind(
        input.now,
        input.windowMs,
        input.now,
        input.errorCode,
        input.now,
        input.now,
        input.now,
        doubleDuration,
        input.now,
        input.windowMs,
        input.threshold,
        input.now,
        baseDuration,
        input.now,
        input.now,
        input.windowMs,
        input.threshold,
        id,
      );
  }

  async recordFailureAtomic(
    id: string,
    input: {
      now: number;
      windowMs: number;
      threshold: number;
      circuitCooldownMs: number;
      maxCircuitCooldownMs: number;
      errorCode: string;
    },
  ): Promise<{
    consecutive_failures: number;
    circuit_open_until: number | null;
    health_status: HealthStatus;
    opened_circuit: boolean;
  } | null> {
    const row = await this.prepareRecordFailureAtomicStatement(id, input).first<{
      consecutive_failures: number;
      circuit_open_until: number | null;
      health_status: HealthStatus;
    }>();

    if (!row) return null;
    return {
      consecutive_failures: Number(row.consecutive_failures),
      circuit_open_until: row.circuit_open_until !== null ? Number(row.circuit_open_until) : null,
      health_status: row.health_status,
      opened_circuit: row.health_status === 'cooldown',
    };
  }

  prepareResetHealthOnSuccessStatement(
    id: string,
    now: number,
    requireAccountProbe?: { accountId: string; probeToken: string },
  ): D1PreparedStatement {
    if (requireAccountProbe) {
      return this.db
        .prepare(
          `UPDATE providers SET
            health_status = 'healthy',
            consecutive_failures = 0,
            circuit_open_until = NULL,
            last_error_code = NULL,
            last_failure_at = NULL,
            updated_at = ?
          WHERE id = ?
            AND EXISTS (
              SELECT 1 FROM accounts a
              WHERE a.id = ? AND a.half_open_probe_token = ?
            )`,
        )
        .bind(now, id, requireAccountProbe.accountId, requireAccountProbe.probeToken);
    }
    return this.db
      .prepare(
        `UPDATE providers SET
          health_status = 'healthy',
          consecutive_failures = 0,
          circuit_open_until = NULL,
          last_error_code = NULL,
          last_failure_at = NULL,
          updated_at = ?
        WHERE id = ?`,
      )
      .bind(now, id);
  }

  async resetHealthOnSuccess(id: string, now: number): Promise<void> {
    await this.prepareResetHealthOnSuccessStatement(id, now).run();
  }

  async resetHealthManual(id: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE providers SET
          health_status = 'unknown',
          consecutive_failures = 0,
          circuit_open_until = NULL,
          last_error_code = NULL,
          last_failure_at = NULL,
          updated_at = ?
        WHERE id = ?`,
      )
      .bind(now, id)
      .run();
  }

  async updateHealth(
    id: string,
    patch: {
      health_status: HealthStatus;
      consecutive_failures: number;
      circuit_open_until: number | null;
      last_error_code: string | null;
      last_health_check_at?: number | null;
      updated_at: number;
    },
  ): Promise<void> {
    if (patch.last_health_check_at !== undefined) {
      await this.db
        .prepare(
          `UPDATE providers SET
            health_status = ?, consecutive_failures = ?, circuit_open_until = ?,
            last_error_code = ?, last_health_check_at = ?, updated_at = ?
          WHERE id = ?`,
        )
        .bind(
          patch.health_status,
          patch.consecutive_failures,
          patch.circuit_open_until,
          patch.last_error_code,
          patch.last_health_check_at,
          patch.updated_at,
          id,
        )
        .run();
    } else {
      await this.db
        .prepare(
          `UPDATE providers SET
            health_status = ?, consecutive_failures = ?, circuit_open_until = ?,
            last_error_code = ?, updated_at = ?
          WHERE id = ?`,
        )
        .bind(
          patch.health_status,
          patch.consecutive_failures,
          patch.circuit_open_until,
          patch.last_error_code,
          patch.updated_at,
          id,
        )
        .run();
    }
  }

  async deleteWithChildren(id: string): Promise<boolean> {
    const existing = await this.findById(id);
    if (!existing) return false;
    // Order: models (cascades model_account_eligibility after model disappears)
    // -> credentials (satisfies ON DELETE RESTRICT on accounts)
    // -> accounts -> providers.
    await this.db.batch([
      this.db.prepare('DELETE FROM models WHERE provider_id = ?').bind(id),
      this.db.prepare('DELETE FROM credentials WHERE provider_id = ?').bind(id),
      this.db.prepare('DELETE FROM accounts WHERE provider_id = ?').bind(id),
      this.db.prepare('DELETE FROM providers WHERE id = ?').bind(id),
    ]);
    return true;
  }

  prepareOpenCircuitOnAllAccountsOutageStatement(
    providerId: string,
    input: {
      now: number;
      fallbackCircuitOpenUntil: number;
      openAccountCount: number;
      errorCode: string;
      requireZeroIntactSiblings?: boolean;
    },
  ): D1PreparedStatement {
    const intactClause = input.requireZeroIntactSiblings
      ? ` AND NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.provider_id = providers.id
              AND a.enabled = 1
              AND a.health_status != 'invalid'
              AND EXISTS (
                SELECT 1 FROM credentials c
                WHERE c.account_id = a.id
                  AND c.enabled = 1
                  AND c.health_status != 'invalid'
              )
              AND (a.circuit_open_until IS NULL OR a.circuit_open_until <= ?)
          )`
      : '';
    const params: unknown[] = [
      input.openAccountCount,
      input.now,
      input.errorCode,
      providerId,
      input.now,
      input.fallbackCircuitOpenUntil,
      input.now,
      providerId,
    ];
    if (input.requireZeroIntactSiblings) {
      params.push(input.now);
    }
    return this.db
      .prepare(
        `UPDATE providers
         SET health_status = 'cooldown',
             consecutive_failures = ?,
             last_failure_at = ?,
             last_error_code = ?,
             circuit_open_until = COALESCE(
               (SELECT MIN(circuit_open_until)
                FROM accounts
                WHERE provider_id = ?
                  AND enabled = 1
                  AND health_status != 'invalid'
                  AND circuit_open_until > ?),
               ?
             ),
             updated_at = ?
         WHERE id = ?${intactClause}`,
      )
      .bind(...params);
  }

  async openCircuitOnAllAccountsOutage(
    providerId: string,
    input: {
      now: number;
      fallbackCircuitOpenUntil: number;
      openAccountCount: number;
      errorCode: string;
    },
  ): Promise<boolean> {
    const res = await this.prepareOpenCircuitOnAllAccountsOutageStatement(providerId, {
      ...input,
      requireZeroIntactSiblings: true,
    }).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async getCounts(): Promise<{
    total: number;
    enabled: number;
    healthy: number;
    degraded: number;
    cooldown: number;
    invalid: number;
    disabled: number;
  }> {
    const rows = await this.list();
    let enabled = 0;
    let healthy = 0;
    let degraded = 0;
    let cooldown = 0;
    let invalid = 0;
    let disabled = 0;
    for (const r of rows) {
      if (r.enabled === 1) {
        enabled += 1;
        if (r.health_status === 'healthy') healthy += 1;
        else if (r.health_status === 'degraded') degraded += 1;
        else if (r.health_status === 'cooldown') cooldown += 1;
        else if (r.health_status === 'invalid') invalid += 1;
      } else {
        disabled += 1;
      }
    }
    return { total: rows.length, enabled, healthy, degraded, cooldown, invalid, disabled };
  }
}
