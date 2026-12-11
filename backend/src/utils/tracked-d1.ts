import {
  estimatePhysicalWritesForStatement,
  isReadOnlySql,
  type WriteAccountingSnapshot,
} from './d1-write-accounting';

interface StatementRef {
  sql: string;
}

/**
 * Request-scoped D1 proxy that observes every prepared statement and batch() call
 * without executing extra SQL queries, tracking separate API-call, SQLite-change,
 * meta.rows_written, and physical-B-tree counters.
 */
export class TrackedD1Database implements D1Database {
  private readonly stmtSqlMap = new WeakMap<object, StatementRef>();
  private snapshotState: WriteAccountingSnapshot = {
    sqlStatements: 0,
    d1ApiCalls: 0,
    sqliteChanges: 0,
    reportedMetaRowsWritten: 0,
    estimatedPhysicalWrites: 0,
    effectivePhysicalWrites: 0,
  };

  constructor(readonly inner: D1Database) {}

  getSnapshot(): WriteAccountingSnapshot {
    return { ...this.snapshotState };
  }

  /**
   * Computes non-negative deltas relative to an earlier snapshot checkpoint
   * (used to exclude budget Reserve/Reconcile calls when computing execution delta).
   */
  diffSince(baseline: WriteAccountingSnapshot): WriteAccountingSnapshot {
    const sqlStatements = Math.max(0, this.snapshotState.sqlStatements - baseline.sqlStatements);
    const d1ApiCalls = Math.max(0, this.snapshotState.d1ApiCalls - baseline.d1ApiCalls);
    const sqliteChanges = Math.max(0, this.snapshotState.sqliteChanges - baseline.sqliteChanges);
    const reportedMetaRowsWritten = Math.max(
      0,
      this.snapshotState.reportedMetaRowsWritten - baseline.reportedMetaRowsWritten,
    );
    const estimatedPhysicalWrites = Math.max(
      0,
      this.snapshotState.estimatedPhysicalWrites - baseline.estimatedPhysicalWrites,
    );
    return {
      sqlStatements,
      d1ApiCalls,
      sqliteChanges,
      reportedMetaRowsWritten,
      estimatedPhysicalWrites,
      effectivePhysicalWrites: Math.max(reportedMetaRowsWritten, estimatedPhysicalWrites),
    };
  }

  recordStatementExecution(
    sql: string,
    meta?: { changes?: number; rows_written?: number },
    firstRow?: Record<string, unknown> | null,
    countAsApiCall = true,
  ): void {
    const changes = Math.max(0, Number(meta?.changes ?? 0));
    const reported = Math.max(0, Number(meta?.rows_written ?? 0));
    const estimated = estimatePhysicalWritesForStatement({
      sql,
      changes,
      metaRowsWritten: reported,
      returningFirstRow: firstRow,
    });

    this.snapshotState.sqlStatements += 1;
    if (countAsApiCall) {
      this.snapshotState.d1ApiCalls += 1;
    }
    this.snapshotState.sqliteChanges += changes;
    this.snapshotState.reportedMetaRowsWritten += reported;
    this.snapshotState.estimatedPhysicalWrites += estimated;
    this.snapshotState.effectivePhysicalWrites = Math.max(
      this.snapshotState.reportedMetaRowsWritten,
      this.snapshotState.estimatedPhysicalWrites,
    );
  }

  /**
   * Fail-safe pessimistic attribution when a statement or batch fails unexpectedly
   * (e.g., network/D1 transient error where partial persistence state is unknown).
   */
  recordUncertainFailure(sqls: string[]): void {
    for (const sql of sqls) {
      if (isReadOnlySql(sql)) {
        continue;
      }
      const est = estimatePhysicalWritesForStatement({
        sql,
        changes: 1,
        metaRowsWritten: 0,
      });
      this.snapshotState.estimatedPhysicalWrites += est;
    }
    this.snapshotState.effectivePhysicalWrites = Math.max(
      this.snapshotState.reportedMetaRowsWritten,
      this.snapshotState.estimatedPhysicalWrites,
    );
  }

  prepare(query: string): D1PreparedStatement {
    const raw = this.inner.prepare(query);
    return this.wrapStatement(raw, { sql: query });
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const rawStatements: D1PreparedStatement[] = [];
    const sqls: string[] = [];
    for (const stmt of statements) {
      const unwrapped = (stmt as unknown as { __raw?: D1PreparedStatement }).__raw ?? stmt;
      const meta = this.stmtSqlMap.get(stmt as object);
      rawStatements.push(unwrapped);
      sqls.push(meta?.sql ?? '');
    }

    this.snapshotState.d1ApiCalls += 1;
    try {
      const results = await this.inner.batch<T>(rawStatements);
      for (let i = 0; i < results.length; i++) {
        const res = results[i]!;
        const firstRow =
          Array.isArray(res.results) && res.results.length > 0 && typeof res.results[0] === 'object'
            ? (res.results[0] as Record<string, unknown>)
            : null;
        this.recordStatementExecution(
          sqls[i] ?? '',
          res.meta as { changes?: number; rows_written?: number } | undefined,
          firstRow,
          false,
        );
      }
      return results;
    } catch (err) {
      // SQLite/D1 atomically rolls back deterministic SQL/constraint/validation errors (0 persisted writes),
      // whereas ambiguous transport/timeout/internal errors may have persisted before failing.
      if (!isConfirmedBatchRollback(err)) {
        this.recordUncertainFailure(sqls);
      }
      throw err;
    }
  }

  exec(query: string): Promise<D1ExecResult> {
    this.snapshotState.d1ApiCalls += 1;
    this.snapshotState.sqlStatements += 1;
    return this.inner.exec(query);
  }

  dump(): Promise<ArrayBuffer> {
    return this.inner.dump();
  }

  withSession(constraintOrBookmark?: D1SessionBookmark): D1DatabaseSession {
    return this.inner.withSession(constraintOrBookmark);
  }

  wrapStatementProxy(raw: D1PreparedStatement, ref: StatementRef): D1PreparedStatement {
    const stmt = new TrackedD1PreparedStatement(this, raw, ref);
    this.stmtSqlMap.set(stmt, ref);
    return stmt;
  }

  private wrapStatement(raw: D1PreparedStatement, ref: StatementRef): D1PreparedStatement {
    return this.wrapStatementProxy(raw, ref);
  }
}

class TrackedD1PreparedStatement implements D1PreparedStatement {
  readonly __raw: D1PreparedStatement;

  constructor(
    private readonly tracker: TrackedD1Database,
    private readonly inner: D1PreparedStatement,
    private readonly ref: StatementRef,
  ) {
    this.__raw = inner;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return this.tracker.wrapStatementProxy(this.inner.bind(...values), this.ref);
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    if (isReadOnlySql(this.ref.sql)) {
      const value =
        colName !== undefined
          ? await this.inner.first<T>(colName)
          : await this.inner.first<T>();
      this.tracker.recordStatementExecution(
        this.ref.sql,
        { changes: 0, rows_written: 0 },
        null,
        true,
      );
      return value ?? null;
    }

    // Mutating RETURNING queries (e.g., UPSERT/UPDATE ... RETURNING) require `meta` + first row
    // so changes, D1 rows_written, and cold-vs-warm insert telemetry are captured accurately.
    const res = await this.inner.all<Record<string, unknown>>();
    const firstRow = res.results && res.results.length > 0 ? res.results[0]! : null;
    this.tracker.recordStatementExecution(
      this.ref.sql,
      res.meta as { changes?: number; rows_written?: number } | undefined,
      firstRow,
      true,
    );
    if (!firstRow) return null;
    if (colName !== undefined) {
      return (firstRow[colName] as T | undefined) ?? null;
    }
    return firstRow as unknown as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const res = await this.inner.run<T>();
    this.tracker.recordStatementExecution(
      this.ref.sql,
      res.meta as { changes?: number; rows_written?: number } | undefined,
      null,
      true,
    );
    return res;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const res = await this.inner.all<T>();
    const firstRow =
      res.results && res.results.length > 0 && typeof res.results[0] === 'object'
        ? (res.results[0] as Record<string, unknown>)
        : null;
    this.tracker.recordStatementExecution(
      this.ref.sql,
      res.meta as { changes?: number; rows_written?: number } | undefined,
      firstRow,
      true,
    );
    return res;
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<unknown> {
    if (options?.columnNames) {
      return this.inner.raw<T>({ columnNames: true });
    }
    return this.inner.raw<T>();
  }
}

const CONFIRMED_ROLLBACK_PATTERN = new RegExp(
  [
    '\\bD1_TYPE_ERROR\\b',
    '\\bD1_EXEC_ERROR\\b',
    '\\bERR_SQLITE_ERROR\\b',
    '\\bSQLITE_ERROR\\b',
    '\\bSQLITE_(?:CONSTRAINT(?:_[A-Z0-9_]+)?|ABORT(?:_[A-Z0-9_]+)?|READONLY(?:_[A-Z0-9_]+)?|AUTH(?:_[A-Z0-9_]+)?|RANGE|MISUSE|MISMATCH|FULL|TOOBIG|SCHEMA|NOLFS|FORMAT|NOTADB|CANTOPEN|PERM)\\b',
    "Type\\s+'[^']+'\\s+not\\s+supported",
    '\\b(?:UNIQUE|CHECK|FOREIGN\\s+KEY|NOT\\s+NULL|PRIMARY\\s+KEY)\\s+constraint\\s+failed\\b',
    '\\bconstraint\\s+failed\\b',
    '\\bPRIMARY\\s+KEY\\s+must\\s+be\\s+unique\\b',
    '\\bsyntax\\s+error\\b',
    '\\bincomplete\\s+input\\b',
    '\\bno\\s+such\\s+(?:table|column|function|index|module)\\b',
    '\\bhas\\s+no\\s+column\\s+named\\b',
    '\\bambiguous\\s+column\\s+name\\b',
    '\\bwrong\\s+number\\s+of\\s+arguments\\b',
    '\\btoo\\s+many\\s+SQL\\s+variables\\b',
    '\\bdatatype\\s+mismatch\\b',
    '\\bcannot\\s+(?:start\\s+a\\s+transaction|commit|rollback|store)\\b',
    '\\bdatabase\\s+or\\s+disk\\s+is\\s+full\\b',
    '\\battempt\\s+to\\s+write\\s+a\\s+readonly\\s+database\\b',
    '\\brolled\\s*back\\b',
  ].join('|'),
  'i',
);

function extractErrorDiagnostics(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
      const record = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
      if (typeof record.name === 'string') parts.push(record.name);
      if (typeof record.code === 'string') parts.push(record.code);
      if (typeof record.message === 'string') parts.push(record.message);
      current = record.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' ');
}

function isConfirmedBatchRollback(err: unknown): boolean {
  const diagnostics = extractErrorDiagnostics(err);
  if (!diagnostics) return false;
  return CONFIRMED_ROLLBACK_PATTERN.test(diagnostics);
}
