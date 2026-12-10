export interface FallbackGroupRow {
  id: string;
  public_id: string;
  display_name: string;
  required_capabilities_json: string;
  notes: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export class FallbackGroupsRepository {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<FallbackGroupRow[]> {
    const res = await this.db
      .prepare('SELECT * FROM fallback_groups ORDER BY public_id ASC, id ASC')
      .all<FallbackGroupRow>();
    return res.results;
  }

  async findById(id: string): Promise<FallbackGroupRow | null> {
    return this.db.prepare('SELECT * FROM fallback_groups WHERE id = ?').bind(id).first<FallbackGroupRow>();
  }

  async findByPublicId(publicId: string): Promise<FallbackGroupRow | null> {
    return this.db
      .prepare('SELECT * FROM fallback_groups WHERE public_id = ?')
      .bind(publicId)
      .first<FallbackGroupRow>();
  }

  async create(row: FallbackGroupRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO fallback_groups (
          id, public_id, display_name, required_capabilities_json, notes, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.public_id,
        row.display_name,
        row.required_capabilities_json,
        row.notes,
        row.enabled,
        row.created_at,
        row.updated_at,
      )
      .run();
  }

  async update(
    id: string,
    patch: {
      public_id: string;
      display_name: string;
      required_capabilities_json: string;
      notes: string | null;
      enabled: number;
      updated_at: number;
    },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE fallback_groups SET
          public_id = ?, display_name = ?, required_capabilities_json = ?,
          notes = ?, enabled = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        patch.public_id,
        patch.display_name,
        patch.required_capabilities_json,
        patch.notes,
        patch.enabled,
        patch.updated_at,
        id,
      )
      .run();
  }

  async deleteWithModels(id: string): Promise<boolean> {
    const existing = await this.findById(id);
    if (!existing) return false;
    await this.db.batch([
      this.db.prepare('DELETE FROM models WHERE group_id = ?').bind(id),
      this.db.prepare('DELETE FROM fallback_groups WHERE id = ?').bind(id),
    ]);
    return true;
  }
}
