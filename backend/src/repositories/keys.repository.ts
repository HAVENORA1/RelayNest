export interface GatewayClientRow {
  id: string;
  label: string;
  key_hash: string;
  key_prefix: string;
  key_last4: string;
  enabled: number;
  rate_limit_per_min: number | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export class KeysRepository {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<Omit<GatewayClientRow, 'key_hash'>[]> {
    const res = await this.db
      .prepare(
        `SELECT id, label, key_prefix, key_last4, enabled, rate_limit_per_min,
                created_at, last_used_at, revoked_at
         FROM gateway_clients
         ORDER BY created_at DESC, id ASC`,
      )
      .all<Omit<GatewayClientRow, 'key_hash'>>();
    return res.results;
  }

  async findById(id: string): Promise<GatewayClientRow | null> {
    return this.db
      .prepare('SELECT * FROM gateway_clients WHERE id = ?')
      .bind(id)
      .first<GatewayClientRow>();
  }

  async findByHash(keyHash: string): Promise<GatewayClientRow | null> {
    return this.db
      .prepare('SELECT * FROM gateway_clients WHERE key_hash = ?')
      .bind(keyHash)
      .first<GatewayClientRow>();
  }

  async create(row: GatewayClientRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO gateway_clients (
          id, label, key_hash, key_prefix, key_last4, enabled,
          rate_limit_per_min, created_at, last_used_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.label,
        row.key_hash,
        row.key_prefix,
        row.key_last4,
        row.enabled,
        row.rate_limit_per_min,
        row.created_at,
        row.last_used_at,
        row.revoked_at,
      )
      .run();
  }

  async revoke(id: string, revokedAt: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE gateway_clients
         SET enabled = 0, revoked_at = COALESCE(revoked_at, ?)
         WHERE id = ?`,
      )
      .bind(revokedAt, id)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async update(
    id: string,
    patch: { label?: string; enabled?: number; rate_limit_per_min?: number | null },
  ): Promise<void> {
    const existing = await this.findById(id);
    if (!existing) return;
    await this.db
      .prepare(
        `UPDATE gateway_clients SET
          label = ?, enabled = ?, rate_limit_per_min = ?
         WHERE id = ?`,
      )
      .bind(
        patch.label ?? existing.label,
        patch.enabled ?? existing.enabled,
        patch.rate_limit_per_min === undefined
          ? existing.rate_limit_per_min
          : patch.rate_limit_per_min,
        id,
      )
      .run();
  }

  async rotateAtomic(oldId: string, revokedAt: number, replacement: GatewayClientRow): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE gateway_clients
           SET enabled = 0, revoked_at = COALESCE(revoked_at, ?)
           WHERE id = ?`,
        )
        .bind(revokedAt, oldId),
      this.db
        .prepare(
          `INSERT INTO gateway_clients (
            id, label, key_hash, key_prefix, key_last4, enabled,
            rate_limit_per_min, created_at, last_used_at, revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          replacement.id,
          replacement.label,
          replacement.key_hash,
          replacement.key_prefix,
          replacement.key_last4,
          replacement.enabled,
          replacement.rate_limit_per_min,
          replacement.created_at,
          replacement.last_used_at,
          replacement.revoked_at,
        ),
    ]);
  }

  prepareTouchLastUsedThrottledStatement(
    id: string,
    now: number,
    throttleMs = 3_600_000,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE gateway_clients SET last_used_at = ?
         WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
      .bind(now, id, now - throttleMs);
  }

  async touchLastUsedThrottled(id: string, now: number, throttleMs = 3_600_000): Promise<void> {
    await this.prepareTouchLastUsedThrottledStatement(id, now, throttleMs).run();
  }

  async getCounts(): Promise<{ total: number; enabled: number }> {
    const rows = await this.list();
    let enabled = 0;
    for (const r of rows) {
      if (r.enabled === 1 && r.revoked_at === null) enabled += 1;
    }
    return { total: rows.length, enabled };
  }
}
