import type { HealthStatus } from '../types';

export interface CredentialRow {
  id: string;
  provider_id: string;
  account_id: string;
  label: string;
  encrypted_secret: string;
  encryption_key_version: number;
  key_fingerprint: string;
  enabled: number;
  health_status: HealthStatus;
  cooldown_until: number | null;
  consecutive_failures: number;
  last_used_at: number | null;
  last_error_code: string | null;
  last_tested_at: number | null;
  created_at: number;
  updated_at: number;
}

export class CredentialsRepository {
  constructor(private readonly db: D1Database) {}

  async listByProvider(providerId: string): Promise<CredentialRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM credentials WHERE provider_id = ? ORDER BY created_at ASC, id ASC')
      .bind(providerId)
      .all<CredentialRow>();
    return res.results;
  }

  async listByAccount(accountId: string): Promise<CredentialRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM credentials WHERE account_id = ? ORDER BY created_at ASC, id ASC')
      .bind(accountId)
      .all<CredentialRow>();
    return res.results;
  }

  async listByAccounts(accountIds: string[]): Promise<CredentialRow[]> {
    if (accountIds.length === 0) return [];
    const placeholders = accountIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(
        `SELECT * FROM credentials
         WHERE account_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .bind(...accountIds)
      .all<CredentialRow>();
    return res.results;
  }

  async listAll(): Promise<CredentialRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM credentials ORDER BY provider_id ASC, created_at ASC, id ASC')
      .all<CredentialRow>();
    return res.results;
  }

  async listEligibleByProviders(providerIds: string[], now: number): Promise<CredentialRow[]> {
    if (providerIds.length === 0) return [];
    const placeholders = providerIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(
        `SELECT * FROM credentials
         WHERE provider_id IN (${placeholders})
           AND enabled = 1
           AND health_status != 'invalid'
           AND (cooldown_until IS NULL OR cooldown_until <= ?)
         ORDER BY last_used_at IS NOT NULL, last_used_at ASC, id ASC`,
      )
      .bind(...providerIds, now)
      .all<CredentialRow>();
    return res.results;
  }

  async listAllEnabledByProviders(providerIds: string[]): Promise<CredentialRow[]> {
    if (providerIds.length === 0) return [];
    const placeholders = providerIds.map(() => '?').join(',');
    const res = await this.db
      .prepare(
        `SELECT * FROM credentials
         WHERE provider_id IN (${placeholders}) AND enabled = 1
         ORDER BY last_used_at IS NOT NULL, last_used_at ASC, id ASC`,
      )
      .bind(...providerIds)
      .all<CredentialRow>();
    return res.results;
  }

  async findById(id: string): Promise<CredentialRow | null> {
    return this.db.prepare('SELECT * FROM credentials WHERE id = ?').bind(id).first<CredentialRow>();
  }

  async create(row: Omit<CredentialRow, 'cooldown_until' | 'consecutive_failures' | 'last_used_at' | 'last_error_code' | 'last_tested_at'>): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO credentials (
          id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint,
          enabled, health_status, cooldown_until, consecutive_failures, last_used_at,
          last_error_code, last_tested_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        row.id,
        row.provider_id,
        row.account_id,
        row.label,
        row.encrypted_secret,
        row.encryption_key_version,
        row.key_fingerprint,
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
      account_id?: string;
      label?: string;
      enabled?: number;
      health_status?: HealthStatus;
      cooldown_until?: number | null;
      updated_at: number;
    },
  ): Promise<void> {
    const existing = await this.findById(id);
    if (!existing) return;
    await this.db
      .prepare(
        `UPDATE credentials SET
          account_id = ?, label = ?, enabled = ?, health_status = ?, cooldown_until = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        patch.account_id ?? existing.account_id,
        patch.label ?? existing.label,
        patch.enabled ?? existing.enabled,
        patch.health_status ?? existing.health_status,
        patch.cooldown_until === undefined ? existing.cooldown_until : patch.cooldown_until,
        patch.updated_at,
        id,
      )
      .run();
  }

  prepareUpdateHealthStatement(
    id: string,
    patch: {
      health_status: HealthStatus;
      cooldown_until: number | null;
      consecutive_failures: number;
      last_error_code: string | null;
      last_tested_at?: number | null;
      updated_at: number;
    },
  ): D1PreparedStatement {
    if (patch.last_tested_at !== undefined) {
      return this.db
        .prepare(
          `UPDATE credentials SET
            health_status = ?, cooldown_until = ?, consecutive_failures = ?,
            last_error_code = ?, last_tested_at = ?, updated_at = ?
          WHERE id = ?`,
        )
        .bind(
          patch.health_status,
          patch.cooldown_until,
          patch.consecutive_failures,
          patch.last_error_code,
          patch.last_tested_at,
          patch.updated_at,
          id,
        );
    }
    return this.db
      .prepare(
        `UPDATE credentials SET
          health_status = ?, cooldown_until = ?, consecutive_failures = ?,
          last_error_code = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        patch.health_status,
        patch.cooldown_until,
        patch.consecutive_failures,
        patch.last_error_code,
        patch.updated_at,
        id,
      );
  }

  async updateHealth(
    id: string,
    patch: {
      health_status: HealthStatus;
      cooldown_until: number | null;
      consecutive_failures: number;
      last_error_code: string | null;
      last_tested_at?: number | null;
      updated_at: number;
    },
  ): Promise<void> {
    await this.prepareUpdateHealthStatement(id, patch).run();
  }

  prepareTouchLastUsedThrottledStatement(
    id: string,
    now: number,
    throttleMs = 3_600_000,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE credentials SET last_used_at = ?, updated_at = ?
         WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
      .bind(now, now, id, now - throttleMs);
  }

  async touchLastUsedThrottled(id: string, now: number, throttleMs = 3_600_000): Promise<void> {
    await this.prepareTouchLastUsedThrottledStatement(id, now, throttleMs).run();
  }

  async delete(id: string): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM credentials WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async getCounts(): Promise<{ total: number; enabled: number; invalid: number; cooldown: number }> {
    const rows = await this.listAll();
    const now = Date.now();
    let enabled = 0;
    let invalid = 0;
    let cooldown = 0;
    for (const r of rows) {
      if (r.enabled === 1) enabled += 1;
      if (r.health_status === 'invalid') invalid += 1;
      if (r.health_status === 'cooldown' || (r.cooldown_until !== null && r.cooldown_until > now)) {
        cooldown += 1;
      }
    }
    return { total: rows.length, enabled, invalid, cooldown };
  }
}
