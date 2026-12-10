export interface SettingRow {
  key: string;
  value_json: string;
  updated_at: number;
}

export class SettingsRepository {
  constructor(private readonly db: D1Database) {}

  async listAll(): Promise<SettingRow[]> {
    const res = await this.db.prepare('SELECT * FROM settings ORDER BY key ASC').all<SettingRow>();
    return res.results;
  }

  async getRaw(key: string): Promise<string | null> {
    const row = await this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .bind(key)
      .first<{ value_json: string }>();
    return row?.value_json ?? null;
  }

  async getJson<T>(key: string, fallback: T): Promise<T> {
    const raw = await this.getRaw(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  async setJson(key: string, value: unknown, updatedAt: number): Promise<void> {
    const serialized = JSON.stringify(value);
    await this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .bind(key, serialized, updatedAt)
      .run();
  }

  async setJsonBatch(
    entries: Array<{ key: string; value: unknown }>,
    updatedAt: number,
  ): Promise<void> {
    if (entries.length === 0) return;
    const statements = entries.map((entry) =>
      this.db
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`,
        )
        .bind(entry.key, JSON.stringify(entry.value), updatedAt),
    );
    await this.db.batch(statements);
  }
}
