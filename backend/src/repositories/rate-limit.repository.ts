export class RateLimitRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Atomically increments and verifies a fixed-window slot in D1.
   * Returns the new count if allowed, or null if the limit was already reached.
   */
  async acquireSlot(
    scope: string,
    windowStart: number,
    expiresAt: number,
    limit: number,
    now: number,
  ): Promise<number | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(scope, window_start) DO UPDATE SET
           count = count + 1,
           updated_at = excluded.updated_at
         WHERE rate_limit_windows.count < ?
         RETURNING count`,
      )
      .bind(scope, windowStart, expiresAt, now, limit)
      .first<{ count: number }>();

    if (!row) return null;
    return Number(row.count);
  }

  async deleteExpired(now: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM rate_limit_windows
         WHERE rowid IN (
           SELECT rowid FROM rate_limit_windows WHERE expires_at < ? LIMIT ?
         )`,
      )
      .bind(now, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }
}
