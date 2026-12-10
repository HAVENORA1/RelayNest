export interface AuditEventRow {
  id: string;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  safe_metadata_json: string;
  created_at: number;
}

export class AuditRepository {
  constructor(private readonly db: D1Database) {}

  async create(row: AuditEventRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_events (
          id, actor, action, resource_type, resource_id, safe_metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.actor,
        row.action,
        row.resource_type,
        row.resource_id,
        row.safe_metadata_json,
        row.created_at,
      )
      .run();
  }

  async list(limit = 50, cursorCreatedAt?: number): Promise<AuditEventRow[]> {
    if (cursorCreatedAt !== undefined) {
      const res = await this.db
        .prepare(
          `SELECT * FROM audit_events
           WHERE created_at < ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .bind(cursorCreatedAt, limit)
        .all<AuditEventRow>();
      return res.results;
    }
    const res = await this.db
      .prepare('SELECT * FROM audit_events ORDER BY created_at DESC, id DESC LIMIT ?')
      .bind(limit)
      .all<AuditEventRow>();
    return res.results;
  }

  async deleteOld(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM audit_events
         WHERE id IN (SELECT id FROM audit_events WHERE created_at < ? LIMIT ?)`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }
}
