import type { EligibilityMode, HealthStatus } from '../types';

export interface AccountRow {
  id: string;
  provider_id: string;
  label: string;
  owner_note: string | null;
  priority: number;
  enabled: number;
  health_status: HealthStatus;
  circuit_open_until: number | null;
  half_open_probe_token: string | null;
  half_open_probe_expires_at: number | null;
  consecutive_failures: number;
  last_failure_at: number | null;
  last_used_at: number | null;
  last_error_code: string | null;
  last_health_check_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AccountFailureResult {
  consecutive_failures: number;
  circuit_open_until: number | null;
  health_status: HealthStatus;
  opened_circuit: boolean;
}

export interface DeleteAccountGuardedOptions {
  accountId: string;
  providerId: string;
  now: number;
  reassignToAccountId?: string;
  transferModelEligibility?: boolean;
  onEmptyModelEligibility?: 'switch_to_all_accounts' | 'disable_models';
  confirmLastAccount?: boolean;
}

export interface AccountDeletionContext {
  credentialsCount: number;
  affectedSelectedModels: Array<{ id: string; upstream_model_id: string; display_name: string; enabled: number }>;
  remainingAccountsCount: number;
  providerEnabled: boolean;
  enabledModelsCount: number;
}

export class AccountsRepository {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<AccountRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM accounts ORDER BY priority ASC, label ASC, id ASC')
      .all<AccountRow>();
    return res.results;
  }

  async listByProvider(providerId: string): Promise<AccountRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM accounts WHERE provider_id = ? ORDER BY priority ASC, label ASC, id ASC')
      .bind(providerId)
      .all<AccountRow>();
    return res.results;
  }

  async listByProviders(providerIds: string[]): Promise<AccountRow[]> {
    if (providerIds.length === 0) return [];
    const placeholders = providerIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(
        `SELECT * FROM accounts
         WHERE provider_id IN (${placeholders})
         ORDER BY priority ASC, label ASC, id ASC`,
      )
      .bind(...providerIds)
      .all<AccountRow>();
    return res.results;
  }

  async findById(id: string): Promise<AccountRow | null> {
    return this.db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first<AccountRow>();
  }

  async findByProviderAndLabel(providerId: string, label: string): Promise<AccountRow | null> {
    return this.db
      .prepare('SELECT * FROM accounts WHERE provider_id = ? AND lower(label) = lower(?)')
      .bind(providerId, label)
      .first<AccountRow>();
  }

  async listEligibleModelIds(accountId: string): Promise<string[]> {
    const res = await this.db
      .prepare('SELECT model_id FROM model_account_eligibility WHERE account_id = ? ORDER BY model_id ASC')
      .bind(accountId)
      .all<{ model_id: string }>();
    return res.results.map((r) => r.model_id);
  }

  async create(row: {
    id: string;
    provider_id: string;
    label: string;
    owner_note: string | null;
    priority: number;
    enabled: number;
    health_status: HealthStatus;
    created_at: number;
    updated_at: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO accounts (
          id, provider_id, label, owner_note, priority, enabled, health_status,
          circuit_open_until, half_open_probe_token, half_open_probe_expires_at,
          consecutive_failures, last_failure_at, last_used_at, last_error_code,
          last_health_check_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        row.id,
        row.provider_id,
        row.label,
        row.owner_note,
        row.priority,
        row.enabled,
        row.health_status,
        row.created_at,
        row.updated_at,
      )
      .run();
  }

  async updateMetadata(
    id: string,
    patch: {
      label: string;
      owner_note: string | null;
      priority: number;
      enabled: number;
      updated_at: number;
    },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE accounts SET
          label = ?, owner_note = ?, priority = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(patch.label, patch.owner_note, patch.priority, patch.enabled, patch.updated_at, id)
      .run();
  }

  async resetHealthManual(id: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE accounts SET
          health_status = 'unknown',
          circuit_open_until = NULL,
          half_open_probe_token = NULL,
          half_open_probe_expires_at = NULL,
          consecutive_failures = 0,
          last_failure_at = NULL,
          last_error_code = NULL,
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
      circuit_open_until: number | null;
      consecutive_failures: number;
      last_error_code: string | null;
      last_failure_at?: number | null;
      last_health_check_at?: number | null;
      clearProbeLease?: boolean;
      updated_at: number;
    },
  ): Promise<void> {
    const sets = [
      'health_status = ?',
      'circuit_open_until = ?',
      'consecutive_failures = ?',
      'last_error_code = ?',
    ];
    const params: unknown[] = [
      patch.health_status,
      patch.circuit_open_until,
      patch.consecutive_failures,
      patch.last_error_code,
    ];
    if (patch.last_failure_at !== undefined) {
      sets.push('last_failure_at = ?');
      params.push(patch.last_failure_at);
    }
    if (patch.last_health_check_at !== undefined) {
      sets.push('last_health_check_at = ?');
      params.push(patch.last_health_check_at);
    }
    if (patch.clearProbeLease) {
      sets.push('half_open_probe_token = NULL', 'half_open_probe_expires_at = NULL');
    }
    sets.push('updated_at = ?');
    params.push(patch.updated_at, id);

    await this.db
      .prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...params)
      .run();
  }

  prepareTouchLastUsedThrottledStatement(
    id: string,
    now: number,
    throttleMs = 3_600_000,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE accounts SET last_used_at = ?, updated_at = ?
         WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
      .bind(now, now, id, now - throttleMs);
  }

  async touchLastUsedThrottled(id: string, now: number, throttleMs = 3_600_000): Promise<void> {
    await this.prepareTouchLastUsedThrottledStatement(id, now, throttleMs).run();
  }

  async tryAcquireHalfOpenProbe(
    accountId: string,
    now: number,
    leaseDurationMs: number,
  ): Promise<string | null> {
    const probeToken = `prb_${crypto.randomUUID()}`;
    const leaseExpiresAt = now + Math.max(1000, Math.min(leaseDurationMs, 125_000));
    const row = await this.db
      .prepare(
        `UPDATE accounts
         SET
           half_open_probe_token = ?,
           half_open_probe_expires_at = ?,
           updated_at = ?
         WHERE id = ?
           AND enabled = 1
           AND health_status != 'invalid'
           AND circuit_open_until IS NOT NULL
           AND circuit_open_until <= ?
           AND (half_open_probe_expires_at IS NULL OR half_open_probe_expires_at <= ?)
         RETURNING id, half_open_probe_token`,
      )
      .bind(probeToken, leaseExpiresAt, now, accountId, now, now)
      .first<{ id: string; half_open_probe_token: string }>();
    return row?.half_open_probe_token ?? null;
  }

  prepareReleaseHalfOpenProbeLeaseStatement(
    accountId: string,
    probeToken: string,
    now: number,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE accounts
         SET half_open_probe_token = NULL,
             half_open_probe_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND half_open_probe_token = ?`,
      )
      .bind(now, accountId, probeToken);
  }

  async releaseHalfOpenProbeLease(accountId: string, probeToken: string, now: number): Promise<boolean> {
    const res = await this.prepareReleaseHalfOpenProbeLeaseStatement(accountId, probeToken, now).run();
    return (res.meta.changes ?? 0) > 0;
  }

  prepareResetHealthOnSuccessStatement(
    accountId: string,
    now: number,
    expectedProbeToken?: string,
    lastHealthCheckAt?: number,
  ): D1PreparedStatement {
    const healthCheckClause = lastHealthCheckAt !== undefined ? ', last_health_check_at = ?' : '';
    const params: unknown[] = [now];
    if (lastHealthCheckAt !== undefined) {
      params.push(lastHealthCheckAt);
    }
    params.push(accountId);
    let whereExtra = '';
    if (expectedProbeToken !== undefined) {
      whereExtra = ' AND half_open_probe_token = ?';
      params.push(expectedProbeToken);
    }
    return this.db
      .prepare(
        `UPDATE accounts
         SET health_status = 'healthy',
             consecutive_failures = 0,
             circuit_open_until = NULL,
             half_open_probe_token = NULL,
             half_open_probe_expires_at = NULL,
             last_error_code = NULL,
             last_failure_at = NULL,
             updated_at = ?${healthCheckClause}
         WHERE id = ?${whereExtra}`,
      )
      .bind(...params);
  }

  async resetHealthOnSuccess(
    accountId: string,
    now: number,
    expectedProbeToken?: string,
    lastHealthCheckAt?: number,
  ): Promise<boolean> {
    const res = await this.prepareResetHealthOnSuccessStatement(
      accountId,
      now,
      expectedProbeToken,
      lastHealthCheckAt,
    ).run();
    return (res.meta.changes ?? 0) > 0;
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
    const baseDuration = Math.min(input.maxCircuitCooldownMs, input.circuitCooldownMs);
    return this.db
      .prepare(
        `UPDATE accounts
         SET
           consecutive_failures = CASE
             WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1
             ELSE consecutive_failures + 1
           END,
           last_failure_at = ?,
           last_error_code = ?,
           updated_at = ?,
           circuit_open_until = CASE
             WHEN circuit_open_until IS NOT NULL AND circuit_open_until > ?
               THEN circuit_open_until
             WHEN (CASE WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1 ELSE consecutive_failures + 1 END) >= ?
               THEN ? + ?
             ELSE NULL
           END,
           health_status = CASE
             WHEN (circuit_open_until IS NOT NULL AND circuit_open_until > ?)
               OR (CASE WHEN last_failure_at IS NULL OR (? - last_failure_at) > ? THEN 1 ELSE consecutive_failures + 1 END) >= ?
               THEN 'cooldown'
             ELSE 'degraded'
           END
         WHERE id = ?
           AND (circuit_open_until IS NULL OR circuit_open_until > ?)
           AND (half_open_probe_expires_at IS NULL OR half_open_probe_expires_at <= ?)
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
        input.windowMs,
        input.threshold,
        input.now,
        baseDuration,
        input.now,
        input.now,
        input.windowMs,
        input.threshold,
        id,
        input.now,
        input.now,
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
  ): Promise<AccountFailureResult | null> {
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

  prepareRecordHalfOpenFailureAtomicStatement(
    id: string,
    probeToken: string,
    input: {
      now: number;
      circuitCooldownMs: number;
      maxCircuitCooldownMs: number;
      errorCode: string;
    },
  ): D1PreparedStatement {
    const doubleDuration = Math.min(input.maxCircuitCooldownMs, input.circuitCooldownMs * 2);
    return this.db
      .prepare(
        `UPDATE accounts
         SET
           consecutive_failures = consecutive_failures + 1,
           last_failure_at = ?,
           last_error_code = ?,
           circuit_open_until = ? + ?,
           health_status = 'cooldown',
           half_open_probe_token = NULL,
           half_open_probe_expires_at = NULL,
           updated_at = ?
         WHERE id = ? AND half_open_probe_token = ?
         RETURNING consecutive_failures, circuit_open_until, health_status`,
      )
      .bind(
        input.now,
        input.errorCode,
        input.now,
        doubleDuration,
        input.now,
        id,
        probeToken,
      );
  }

  async recordHalfOpenFailureAtomic(
    id: string,
    probeToken: string,
    input: {
      now: number;
      circuitCooldownMs: number;
      maxCircuitCooldownMs: number;
      errorCode: string;
    },
  ): Promise<AccountFailureResult | null> {
    const row = await this.prepareRecordHalfOpenFailureAtomicStatement(id, probeToken, input).first<{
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

  prepareCircuitCapableCountsStatement(
    providerId: string,
    excludedAccountId: string,
    now: number,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_capable,
           COALESCE(SUM(
             CASE WHEN id != ? AND (circuit_open_until IS NULL OR circuit_open_until <= ?)
               THEN 1 ELSE 0 END
           ), 0) AS intact_siblings
         FROM accounts a
         WHERE a.provider_id = ?
           AND a.enabled = 1
           AND a.health_status != 'invalid'
           AND EXISTS (
             SELECT 1 FROM credentials c
             WHERE c.account_id = a.id
               AND c.enabled = 1
               AND c.health_status != 'invalid'
           )`,
      )
      .bind(excludedAccountId, now, providerId);
  }

  async getCircuitCapableCounts(
    providerId: string,
    excludedAccountId: string,
    now: number,
  ): Promise<{ totalCapable: number; intactSiblings: number }> {
    const row = await this.prepareCircuitCapableCountsStatement(
      providerId,
      excludedAccountId,
      now,
    ).first<{ total_capable: number; intact_siblings: number }>();

    return {
      totalCapable: Number(row?.total_capable ?? 0),
      intactSiblings: Number(row?.intact_siblings ?? 0),
    };
  }

  async getDeletionContext(accountId: string, providerId: string): Promise<AccountDeletionContext> {
    const [credRow, affectedModelsRes, remainingRow, providerRow, enabledModelsRow] =
      await this.db.batch([
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM credentials WHERE account_id = ?')
          .bind(accountId),
        this.db
          .prepare(
            `SELECT m.id, m.upstream_model_id, m.display_name, m.enabled
             FROM models m
             WHERE m.provider_id = ?
               AND m.eligibility_mode = 'selected_accounts'
               AND EXISTS (
                 SELECT 1 FROM model_account_eligibility e1
                 WHERE e1.model_id = m.id AND e1.account_id = ?
               )
               AND NOT EXISTS (
                 SELECT 1 FROM model_account_eligibility e2
                 WHERE e2.model_id = m.id AND e2.account_id != ?
               )`,
          )
          .bind(providerId, accountId, accountId),
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM accounts WHERE provider_id = ? AND id != ?')
          .bind(providerId, accountId),
        this.db.prepare('SELECT enabled FROM providers WHERE id = ?').bind(providerId),
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM models WHERE provider_id = ? AND enabled = 1')
          .bind(providerId),
      ]);

    const credCount = Number(
      (credRow?.results[0] as { cnt?: number } | undefined)?.cnt ?? 0,
    );
    const affectedModels =
      (affectedModelsRes?.results as
        | Array<{
            id: string;
            upstream_model_id: string;
            display_name: string;
            enabled: number;
          }>
        | undefined) ?? [];
    const remainingCount = Number(
      (remainingRow?.results[0] as { cnt?: number } | undefined)?.cnt ?? 0,
    );
    const providerEnabled =
      Number((providerRow?.results[0] as { enabled?: number } | undefined)?.enabled ?? 0) === 1;
    const enabledModelsCount = Number(
      (enabledModelsRow?.results[0] as { cnt?: number } | undefined)?.cnt ?? 0,
    );

    return {
      credentialsCount: credCount,
      affectedSelectedModels: affectedModels,
      remainingAccountsCount: remainingCount,
      providerEnabled,
      enabledModelsCount,
    };
  }

  /**
   * Executes Account deletion inside a single atomic D1 batch backed by ON DELETE RESTRICT,
   * composite FK locks, selected_accounts triggers, and conditional last-account rollback.
   */
  async deleteGuarded(opts: DeleteAccountGuardedOptions): Promise<boolean> {
    const stmts: D1PreparedStatement[] = [];

    if (opts.reassignToAccountId) {
      // Atomic same-provider target check inside transaction
      stmts.push(
        this.db
          .prepare(
            `SELECT CASE WHEN EXISTS(
               SELECT 1 FROM accounts t
               WHERE t.id = ? AND t.provider_id = ? AND t.id != ?
             ) THEN '{}' ELSE json('{invalid_reassign_target') END`,
          )
          .bind(opts.reassignToAccountId, opts.providerId, opts.accountId),
      );

      stmts.push(
        this.db
          .prepare(
            `UPDATE credentials
             SET account_id = ?, updated_at = ?
             WHERE account_id = ? AND provider_id = ?`,
          )
          .bind(opts.reassignToAccountId, opts.now, opts.accountId, opts.providerId),
      );

      if (opts.transferModelEligibility) {
        stmts.push(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO model_account_eligibility (model_id, account_id, created_at)
               SELECT mae.model_id, ?, ?
               FROM model_account_eligibility mae
               JOIN models m ON m.id = mae.model_id
               WHERE mae.account_id = ? AND m.provider_id = ?`,
            )
            .bind(opts.reassignToAccountId, opts.now, opts.accountId, opts.providerId),
        );
      }
    }

    if (opts.onEmptyModelEligibility === 'switch_to_all_accounts') {
      stmts.push(
        this.db
          .prepare(
            `UPDATE models
             SET eligibility_mode = 'all_accounts', updated_at = ?
             WHERE id IN (
               SELECT m2.id
               FROM models m2
               WHERE m2.provider_id = ?
                 AND m2.eligibility_mode = 'selected_accounts'
                 AND EXISTS (
                   SELECT 1 FROM model_account_eligibility e1
                   WHERE e1.model_id = m2.id AND e1.account_id = ?
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM model_account_eligibility e2
                   WHERE e2.model_id = m2.id AND e2.account_id != ?
                 )
             )`,
          )
          .bind(opts.now, opts.providerId, opts.accountId, opts.accountId),
      );
    } else if (opts.onEmptyModelEligibility === 'disable_models') {
      // Clearing eligibility_mode to all_accounts alongside enabled = 0 satisfies trg_mae_no_empty_del
      stmts.push(
        this.db
          .prepare(
            `UPDATE models
             SET enabled = 0, eligibility_mode = 'all_accounts', updated_at = ?
             WHERE id IN (
               SELECT m2.id
               FROM models m2
               WHERE m2.provider_id = ?
                 AND m2.eligibility_mode = 'selected_accounts'
                 AND EXISTS (
                   SELECT 1 FROM model_account_eligibility e1
                   WHERE e1.model_id = m2.id AND e1.account_id = ?
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM model_account_eligibility e2
                   WHERE e2.model_id = m2.id AND e2.account_id != ?
                 )
             )`,
          )
          .bind(opts.now, opts.providerId, opts.accountId, opts.accountId),
      );
    }

    stmts.push(
      this.db
        .prepare('DELETE FROM accounts WHERE id = ? AND provider_id = ?')
        .bind(opts.accountId, opts.providerId),
    );

    if (!opts.confirmLastAccount) {
      stmts.push(
        this.db
          .prepare(
            `SELECT CASE WHEN EXISTS(SELECT 1 FROM providers p WHERE p.id = ? AND p.enabled = 1)
                         AND NOT EXISTS(SELECT 1 FROM accounts a WHERE a.provider_id = ?)
                         AND EXISTS(SELECT 1 FROM models m WHERE m.provider_id = ? AND m.enabled = 1)
                        THEN json('{last_account_on_active_provider') ELSE '{}' END`,
          )
          .bind(opts.providerId, opts.providerId, opts.providerId),
      );
    }

    const results = await this.db.batch(stmts);
    const deleteResult = results[opts.confirmLastAccount ? results.length - 1 : results.length - 2];
    return (deleteResult?.meta.changes ?? 0) > 0;
  }

  async listModelEligibilityCounts(modelIds: string[]): Promise<Map<string, EligibilityMode>> {
    if (modelIds.length === 0) return new Map();
    const placeholders = modelIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(`SELECT id, eligibility_mode FROM models WHERE id IN (${placeholders})`)
      .bind(...modelIds)
      .all<{ id: string; eligibility_mode: EligibilityMode }>();
    const map = new Map<string, EligibilityMode>();
    for (const r of res.results) {
      map.set(r.id, r.eligibility_mode);
    }
    return map;
  }
}
