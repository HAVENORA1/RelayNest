import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export interface WriteStats {
  totalChanges: number;
  apiCalls: number;
  statementsExecuted: number;
  byOperation: {
    select: number;
    insert: number;
    update: number;
    delete: number;
    other: number;
  };
  history: Array<{ sql: string; changes: number }>;
}

function classifySql(sql: string): keyof WriteStats['byOperation'] {
  const head = sql.trimStart().slice(0, 10).toUpperCase();
  if (head.startsWith('SELECT') || head.startsWith('WITH') || head.startsWith('PRAGMA')) return 'select';
  if (head.startsWith('INSERT')) return 'insert';
  if (head.startsWith('UPDATE')) return 'update';
  if (head.startsWith('DELETE')) return 'delete';
  return 'other';
}

function toD1Param(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export class SqliteD1Database implements D1Database {
  readonly db: DatabaseSync;
  unavailable = false;
  failOnPattern: RegExp | null = null;
  private batchTail: Promise<void> = Promise.resolve();
  private readonly appliedMigrations = new Set<string>();
  stats: WriteStats = {
    totalChanges: 0,
    apiCalls: 0,
    statementsExecuted: 0,
    byOperation: { select: 0, insert: 0, update: 0, delete: 0, other: 0 },
    history: [],
  };

  constructor(location = ':memory:') {
    this.db = new DatabaseSync(location);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  resetStats(): void {
    this.stats = {
      totalChanges: 0,
      apiCalls: 0,
      statementsExecuted: 0,
      byOperation: { select: 0, insert: 0, update: 0, delete: 0, other: 0 },
      history: [],
    };
  }

  /**
   * Mirrors Cloudflare D1's one-time-per-file migration runner; supports stopping at `maxFile`
   * so upgrade tests can populate a realistic pre-migration DB and apply newer migrations next.
   */
  applyMigrations(
    migrationsDir = path.resolve(process.cwd(), 'migrations'),
    options?: { maxFile?: string },
  ): string[] {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => (options?.maxFile ? f <= options.maxFile : true));
    const newlyApplied: string[] = [];
    for (const file of files) {
      if (this.appliedMigrations.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      this.db.exec(sql);
      this.appliedMigrations.add(file);
      newlyApplied.push(file);
    }
    return newlyApplied;
  }

  getAppliedMigrations(): string[] {
    return [...this.appliedMigrations];
  }

  private assertAvailable(sql: string): void {
    if (this.unavailable || (this.failOnPattern && this.failOnPattern.test(sql))) {
      throw new Error('Simulated D1 storage unavailable');
    }
  }

  private inBatch = false;

  private recordExecution(sql: string, changes: number): void {
    const kind = classifySql(sql);
    this.stats.statementsExecuted += 1;
    if (!this.inBatch) {
      this.stats.apiCalls += 1;
    }
    this.stats.byOperation[kind] += 1;
    this.stats.totalChanges += changes;
    this.stats.history.push({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 120), changes });
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this, query, []);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.assertAvailable('BATCH');
    const runTx = async (): Promise<D1Result<T>[]> => {
      this.stats.apiCalls += 1;
      const prevInBatch = this.inBatch;
      this.inBatch = true;
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const res = await stmt.all<T>();
          results.push(res);
        }
        this.db.exec('COMMIT;');
        return results;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        this.inBatch = prevInBatch;
      }
    };

    const next = this.batchTail.then(runTx, runTx);
    this.batchTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.assertAvailable(query);
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  withSession(): D1DatabaseSession {
    throw new Error('withSession not implemented in test harness');
  }

  _executeAll<T>(sql: string, params: unknown[]): D1Result<T> {
    this.assertAvailable(sql);
    const t0 = performance.now();
    const stmt = this.db.prepare(sql);
    const normalizedParams = params.map(toD1Param);
    const kind = classifySql(sql);
    const hasReturning = /\bRETURNING\b/i.test(sql);

    let rows: Record<string, unknown>[] = [];
    let changes = 0;
    let lastRowId = 0;

    if (kind === 'select' || hasReturning) {
      const beforeChanges = Number(
        (this.db.prepare('SELECT total_changes() AS c').get() as { c: number | bigint }).c,
      );
      rows = stmt.all(...normalizedParams);
      const afterChanges = Number(
        (this.db.prepare('SELECT total_changes() AS c').get() as { c: number | bigint }).c,
      );
      changes = afterChanges - beforeChanges;
    } else {
      const info = stmt.run(...normalizedParams);
      changes = Number(info.changes);
      lastRowId = Number(info.lastInsertRowid);
    }

    this.recordExecution(sql, changes);
    const duration = performance.now() - t0;

    return {
      results: rows as T[],
      success: true,
      meta: {
        duration,
        size_after: 0,
        rows_read: rows.length,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly d1: SqliteD1Database,
    private readonly query: string,
    private readonly boundParams: unknown[],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.d1, this.query, values);
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = this.d1._executeAll<Record<string, unknown>>(this.query, this.boundParams);
    const row = res.results[0];
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.d1._executeAll<T>(this.query, this.boundParams);
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.d1._executeAll<T>(this.query, this.boundParams);
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<unknown> {
    const res = this.d1._executeAll<Record<string, unknown>>(this.query, this.boundParams);
    const rows = res.results.map((r) => Object.values(r)) as T[];
    if (options?.columnNames) {
      const cols = res.results[0] ? Object.keys(res.results[0]) : [];
      return [cols, ...rows];
    }
    return rows;
  }
}
