export type AlertSeverity = 'notice' | 'warning' | 'critical' | 'emergency' | 'limit_reached';

export interface AlertEventRow {
  id: string;
  type: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  resource_type: string | null;
  resource_id: string | null;
  dedupe_key: string;
  created_at: number;
  acknowledged_at: number | null;
  resolved_at: number | null;
}

export class AlertsRepository {
  constructor(private readonly db: D1Database) {}

  async list(onlyOpen = false, limit = 50): Promise<AlertEventRow[]> {
    const where = onlyOpen ? 'WHERE resolved_at IS NULL' : '';
    const res = await this.db
      .prepare(`SELECT * FROM alert_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .bind(limit)
      .all<AlertEventRow>();
    return res.results;
  }

  async findById(id: string): Promise<AlertEventRow | null> {
    return this.db.prepare('SELECT * FROM alert_events WHERE id = ?').bind(id).first<AlertEventRow>();
  }

  async hasRecentOpenAlert(dedupeKey: string, sinceMs: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT id FROM alert_events
         WHERE dedupe_key = ? AND resolved_at IS NULL AND created_at >= ?
         LIMIT 1`,
      )
      .bind(dedupeKey, sinceMs)
      .first<{ id: string }>();
    return row !== null;
  }

  prepareCreateDedupedStatement(
    row: AlertEventRow,
    sinceMs: number,
    requireProviderCooldown?: { providerId: string; now: number },
  ): D1PreparedStatement {
    const providerClause = requireProviderCooldown
      ? ` AND EXISTS (SELECT 1 FROM providers p WHERE p.id = ? AND p.health_status = 'cooldown' AND p.circuit_open_until > ?)`
      : '';
    const params: unknown[] = [
      row.id,
      row.type,
      row.severity,
      row.title,
      row.detail,
      row.resource_type,
      row.resource_id,
      row.dedupe_key,
      row.created_at,
      row.acknowledged_at,
      row.resolved_at,
      row.dedupe_key,
      sinceMs,
    ];
    if (requireProviderCooldown) {
      params.push(requireProviderCooldown.providerId, requireProviderCooldown.now);
    }
    return this.db
      .prepare(
        `INSERT INTO alert_events (
          id, type, severity, title, detail, resource_type, resource_id,
          dedupe_key, created_at, acknowledged_at, resolved_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM alert_events
          WHERE dedupe_key = ? AND resolved_at IS NULL AND created_at >= ?
        )${providerClause}`,
      )
      .bind(...params);
  }

  async create(row: AlertEventRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO alert_events (
          id, type, severity, title, detail, resource_type, resource_id,
          dedupe_key, created_at, acknowledged_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.type,
        row.severity,
        row.title,
        row.detail,
        row.resource_type,
        row.resource_id,
        row.dedupe_key,
        row.created_at,
        row.acknowledged_at,
        row.resolved_at,
      )
      .run();
  }

  async acknowledge(id: string, ackAt: number): Promise<boolean> {
    const res = await this.db
      .prepare('UPDATE alert_events SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ?')
      .bind(ackAt, id)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async resolve(id: string, resolvedAt: number): Promise<boolean> {
    const res = await this.db
      .prepare('UPDATE alert_events SET resolved_at = COALESCE(resolved_at, ?) WHERE id = ?')
      .bind(resolvedAt, id)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async deleteOldResolved(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM alert_events
         WHERE id IN (
           SELECT id FROM alert_events
           WHERE resolved_at IS NOT NULL AND resolved_at < ?
           LIMIT ?
         )`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }
}
