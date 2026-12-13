/**
 * Physical D1 B-tree write accounting model for RelayNest.
 *
 * Explicitly distinguishes five separate measurements (never conflating SQLite `totalChanges`
 * with Cloudflare D1 `meta.rows_written`):
 * 1. `sqlStatements`: Individual SQL statements executed (reads + writes).
 * 2. `d1ApiCalls`: D1 Worker API calls (`stmt.all/first/run` + `db.batch()`, where `batch()` = 1 call).
 * 3. `sqliteChanges`: Logical SQLite `changes` (`INSERT`/`UPDATE`/`DELETE` target rows mutated).
 * 4. `reportedMetaRowsWritten`: Runtime `meta.rows_written` reported by Cloudflare D1 (or local mock).
 * 5. `estimatedPhysicalWrites`: Physical B-tree write model (`1` table row + PK autoindex + affected secondary indexes).
 */

export type WriteGuardStage = 0 | 75 | 85 | 95 | 98 | 99.5;

export interface WriteAccountingSnapshot {
  sqlStatements: number;
  d1ApiCalls: number;
  sqliteChanges: number;
  reportedMetaRowsWritten: number;
  estimatedPhysicalWrites: number;
  effectivePhysicalWrites: number;
}

export interface TableIndexSpec {
  /** Base 1 table + 1 PK autoindex + N secondary indexes = full INSERT/DELETE cost per row. */
  insertWritesPerRow: number;
  /** Column sets for indexes (PK + secondary). Used on UPDATE to count only impacted indexes. */
  indexedColumnSets: ReadonlyArray<ReadonlyArray<string>>;
  /** Warm ON CONFLICT DO UPDATE cost when only non-indexed columns change. */
  upsertWarmWritesPerRow?: number;
  /** Account-architecture extension weight when future accounts indexes exist. */
  withAccountsInsertWritesPerRow?: number;
}

export const TABLE_INDEX_SPECS: Record<string, TableIndexSpec> = {
  usage_events: {
    insertWritesPerRow: 7, // 1 table + 1 PK(id) + 5 secondary (0001_init.sql)
    withAccountsInsertWritesPerRow: 8, // + idx_usage_events_account_time
    indexedColumnSets: [
      ['id'],
      ['created_at'],
      ['client_id', 'created_at'],
      ['provider_id', 'created_at'],
      ['model_group_public_id', 'created_at'],
      ['request_id'],
      ['account_id', 'created_at'],
    ],
  },
  usage_daily: {
    insertWritesPerRow: 3, // 1 table + 1 PK(date,provider_id,credential_id) + 1 secondary (0001_init.sql)
    withAccountsInsertWritesPerRow: 5, // + idx_usage_daily_account, idx_usage_daily_cred_date
    upsertWarmWritesPerRow: 1,
    indexedColumnSets: [
      ['date', 'provider_id', 'credential_id', 'account_bucket'],
      ['provider_id', 'date'],
      ['account_id', 'date'],
      ['credential_id', 'date'],
    ],
  },
  gateway_requests: {
    insertWritesPerRow: 4, // 1 table + 1 PK(id) + 2 secondary (client_time, created)
    indexedColumnSets: [['id'], ['client_id', 'created_at'], ['created_at']],
  },
  credentials: {
    insertWritesPerRow: 4, // 1 table + 1 PK(id) + 2 secondary (provider, cooldown)
    withAccountsInsertWritesPerRow: 5, // + idx_credentials_account
    indexedColumnSets: [
      ['id'],
      ['provider_id', 'enabled'],
      ['cooldown_until'],
      ['account_id', 'enabled'],
    ],
  },
  accounts: {
    insertWritesPerRow: 6, // 1 table + 1 PK(id) + 4 secondary (ux_provider_label, ux_id_provider, provider_enabled, circuit)
    indexedColumnSets: [
      ['id'],
      ['provider_id', 'label'],
      ['id', 'provider_id'],
      ['provider_id', 'enabled', 'priority', 'id'],
      ['circuit_open_until', 'half_open_probe_expires_at'],
    ],
  },
  providers: {
    insertWritesPerRow: 3, // 1 table + 1 PK(id) + 1 secondary (enabled, priority, id)
    indexedColumnSets: [['id'], ['enabled', 'priority', 'id']],
  },
  alert_events: {
    insertWritesPerRow: 4, // 1 table + 1 PK(id) + 2 secondary (open, dedupe)
    indexedColumnSets: [['id'], ['resolved_at', 'created_at'], ['dedupe_key', 'created_at']],
  },
  quota_snapshots: {
    insertWritesPerRow: 3, // 1 table + 1 PK(id) + 1 secondary (latest)
    withAccountsInsertWritesPerRow: 4, // + idx_quota_snapshots_account
    indexedColumnSets: [
      ['id'],
      ['credential_id', 'metric', 'observed_at'],
      ['account_id', 'metric', 'observed_at'],
    ],
  },
  rate_limit_windows: {
    insertWritesPerRow: 3, // 1 table + 1 PK(scope,window_start) + 1 secondary (expires_at)
    upsertWarmWritesPerRow: 1,
    indexedColumnSets: [['scope', 'window_start'], ['expires_at']],
  },
  rotation_state: {
    insertWritesPerRow: 2, // 1 table + 1 PK(scope)
    upsertWarmWritesPerRow: 1,
    indexedColumnSets: [['scope']],
  },
  gateway_clients: {
    insertWritesPerRow: 4, // 1 table + 1 PK(id) + 2 secondary (hash, enabled)
    indexedColumnSets: [['id'], ['key_hash'], ['enabled', 'revoked_at']],
  },
  d1_write_budget_daily: {
    insertWritesPerRow: 2, // 1 table + 1 PK(utc_date) + 0 secondary indexes
    upsertWarmWritesPerRow: 1,
    indexedColumnSets: [['utc_date']],
  },
  d1_write_reservations: {
    insertWritesPerRow: 3, // 1 table + 1 PK(id) + 1 secondary (status, expires_at)
    indexedColumnSets: [['id'], ['status', 'expires_at']],
  },
  audit_events: {
    insertWritesPerRow: 4,
    indexedColumnSets: [['id'], ['created_at'], ['resource_type', 'resource_id']],
  },
  hosting_metrics: {
    insertWritesPerRow: 3,
    indexedColumnSets: [['id'], ['metric_name', 'observed_at']],
  },
  models: {
    insertWritesPerRow: 5,
    indexedColumnSets: [
      ['id'],
      ['group_id', 'provider_id', 'upstream_model_id'],
      ['group_id', 'enabled'],
      ['provider_id', 'enabled'],
    ],
  },
  model_account_eligibility: {
    insertWritesPerRow: 3, // 1 table + 1 PK(model_id, account_id) autoindex + 1 idx_mae_account
    indexedColumnSets: [['model_id', 'account_id'], ['account_id']],
  },
  fallback_groups: {
    insertWritesPerRow: 4,
    indexedColumnSets: [['id'], ['public_id'], ['enabled']],
  },
  routing_policies: {
    insertWritesPerRow: 2,
    indexedColumnSets: [['id']],
  },
  settings: {
    insertWritesPerRow: 2,
    upsertWarmWritesPerRow: 1,
    indexedColumnSets: [['key']],
  },
};

function normalizeSqlWithoutLeadingComments(sql: string): string {
  return sql
    .replace(/^\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/\s*)*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true only for read-only SELECT/PRAGMA/read-CTE queries (never for DML or write-CTEs).
 */
export function isReadOnlySql(sql: string): boolean {
  const upper = normalizeSqlWithoutLeadingComments(sql).toUpperCase();
  if (upper.startsWith('SELECT') || upper.startsWith('PRAGMA')) {
    return true;
  }
  if (upper.startsWith('WITH')) {
    return !/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/.test(upper);
  }
  return false;
}

function parseTargetTable(sql: string): {
  op: 'select' | 'insert' | 'upsert' | 'update' | 'delete' | 'other';
  table: string | null;
} {
  const normalized = normalizeSqlWithoutLeadingComments(sql);
  if (isReadOnlySql(normalized)) {
    return { op: 'select', table: null };
  }
  const insMatch = normalized.match(/\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (insMatch) {
    const isUpsert = /\bON\s+CONFLICT\b[\s\S]*\bDO\s+UPDATE\b/i.test(normalized);
    return { op: isUpsert ? 'upsert' : 'insert', table: insMatch[1]!.toLowerCase() };
  }
  const updMatch = normalized.match(/\bUPDATE\s+(?:OR\s+\w+\s+)?["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (updMatch) {
    return { op: 'update', table: updMatch[1]!.toLowerCase() };
  }
  const delMatch = normalized.match(/\bDELETE\s+FROM\s+["`]?([a-zA-Z0-9_]+)["`]?/i);
  if (delMatch) {
    return { op: 'delete', table: delMatch[1]!.toLowerCase() };
  }
  return { op: 'other', table: null };
}

function extractSetColumns(sql: string): Set<string> {
  const normalized = sql.replace(/\s+/g, ' ').trim();
  const match = normalized.match(/\bSET\s+([\s\S]+?)(?:\bWHERE\b|\bRETURNING\b|$)/i);
  if (!match) return new Set();
  const cols = new Set<string>();
  const assignRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*=/g;
  let m: RegExpExecArray | null;
  while ((m = assignRegex.exec(match[1]!)) !== null) {
    // Skip columns appearing inside CASE/WHEN/THEN expressions by checking prefix separator (, or start)
    const idx = m.index;
    const prefix = match[1]!.slice(0, idx).trimEnd();
    if (prefix.length === 0 || prefix.endsWith(',')) {
      cols.add(m[1]!.toLowerCase());
    }
  }
  return cols;
}

/**
 * Estimates physical B-tree writes (1 table row + affected PK/secondary index entries)
 * for an executed SQL statement using SQLite's `changes` count and optional RETURNING metadata.
 */
export function estimatePhysicalWritesForStatement(input: {
  sql: string;
  changes: number;
  metaRowsWritten?: number;
  returningFirstRow?: Record<string, unknown> | null;
  accountsSchemaActive?: boolean;
}): number {
  const changes = Math.max(0, Number.isFinite(input.changes) ? input.changes : 0);
  if (changes === 0) {
    return Math.max(0, Number(input.metaRowsWritten ?? 0));
  }

  const { op, table } = parseTargetTable(input.sql);
  if (op === 'select' || op === 'other' || !table) {
    return Math.max(changes, Number(input.metaRowsWritten ?? 0));
  }

  const spec = TABLE_INDEX_SPECS[table];
  if (!spec) {
    return Math.max(changes, Number(input.metaRowsWritten ?? 0));
  }

  const useAccounts = input.accountsSchemaActive ?? true;
  const fullRowWrites =
    useAccounts && spec.withAccountsInsertWritesPerRow !== undefined
      ? spec.withAccountsInsertWritesPerRow
      : spec.insertWritesPerRow;

  let estimatedPerRow = fullRowWrites;

  if (op === 'update') {
    const updatedCols = extractSetColumns(input.sql);
    let impactedIndexes = 0;
    if (updatedCols.size > 0) {
      for (const idxCols of spec.indexedColumnSets) {
        if (idxCols.some((c) => updatedCols.has(c))) {
          impactedIndexes += 1;
        }
      }
      estimatedPerRow = 1 + impactedIndexes;
    } else {
      estimatedPerRow = fullRowWrites;
    }
  } else if (op === 'upsert') {
    // Distinguish cold INSERT vs warm DO UPDATE cleanly when known without undercounting
    if (table === 'rate_limit_windows' && input.returningFirstRow && 'count' in input.returningFirstRow) {
      const cnt = Number(input.returningFirstRow.count ?? 0);
      estimatedPerRow = cnt === 1 ? fullRowWrites : (spec.upsertWarmWritesPerRow ?? 1);
    } else {
      // Conservative upper bound unless caller already has higher Cloudflare meta.rows_written
      estimatedPerRow = fullRowWrites;
    }
  }

  const modelTotal = changes * estimatedPerRow;
  const reported = Math.max(0, Number(input.metaRowsWritten ?? 0));
  return Math.max(modelTotal, reported);
}

/**
 * Computes conservative worst-case physical B-tree writes per gateway request
 * for atomic reservation, including ledger Reserve + Reconcile (+ Stream Heartbeat) overhead.
 */
export function computeGatewayWorstCaseReservation(input: {
  maxAttempts: number;
  stage: WriteGuardStage;
  isStreaming: boolean;
  streamMaxDurationMs: number;
  heartbeatIntervalMs: number;
  quotaMetricsMax?: number;
  accountsSchemaActive?: boolean;
}): number {
  const attempts = Math.max(0, Math.min(5, Math.floor(input.maxAttempts)));
  const quotaMax = Math.max(0, input.quotaMetricsMax ?? 2);
  const useAccounts = input.accountsSchemaActive ?? true;
  const reserveCost = 6; // 3 d1_write_reservations + up to 3 d1_write_budget_daily (cold seed + update)
  const reconcileCost = 3; // 2 d1_write_reservations + 1 d1_write_budget_daily
  const streamHb = input.isStreaming
    ? computeMaxHeartbeatWrites(input.streamMaxDurationMs, input.heartbeatIntervalMs)
    : 0;

  if (input.stage >= 98) {
    // Stage 98: Rate limit (max 6) + ledger Reserve/Reconcile (+ SSE stream heartbeats if streaming)
    return 6 + streamHb + reserveCost + reconcileCost;
  }

  if (input.stage >= 95) {
    // Stage 95: Aggregate-only safety mode + effective max 1 attempt (RL 6 + usage_daily 5 + up to 1 alert/fallback)
    const dailyMax = useAccounts ? 5 : 3;
    return 6 + dailyMax + 4 + streamHb + reserveCost + reconcileCost;
  }

  if (attempts === 0) {
    // Pre-attempt fail: RL per-min(3) + RL daily(3) + gateway_requests(4) + ledger
    return 10 + reserveCost + reconcileCost;
  }

  const includeQuotasAndTouches = input.stage < 75;
  const effectiveAttempts = input.stage >= 85 ? Math.min(attempts, 2) : attempts;

  // Envelope: gw: cold(3) + gw_daily: cold(3) + rotation_state cold(2) + client touch(0..1) + gateway_requests(4)
  const envelopeMax = 3 + 3 + 2 + (includeQuotasAndTouches ? 1 : 0) + 4;
  // Failed attempt max: 21 pre-0005 vs 27 with accounts + probe lease + account indexes
  const failAttemptMax = useAccounts ? 27 : 21;
  // Winning attempt max (38 with 0005 accounts, M=2, stage<75):
  // usage_events(8) + usage_daily(5) + recoveries(5) + half-open probe lease(2) + touches(2) + quotas(8) + alerts(8) = 38
  const baseWin =
    (useAccounts ? 8 : 7) +
    (useAccounts ? 5 : 3) +
    (useAccounts ? 5 : 3) +
    (useAccounts ? 2 : 0);
  const winExtras = includeQuotasAndTouches
    ? (useAccounts ? 2 : 1) + quotaMax * (useAccounts ? 4 : 3) + quotaMax * 4
    : 0;
  const winAttemptMax = baseWin + winExtras;

  return (
    envelopeMax +
    Math.max(0, effectiveAttempts - 1) * failAttemptMax +
    winAttemptMax +
    streamHb +
    reserveCost +
    reconcileCost
  );
}

export function computeMaxHeartbeatWrites(streamMaxDurationMs: number, heartbeatIntervalMs: number): number {
  const maxMs = Math.max(0, streamMaxDurationMs);
  const interval = Math.max(10_000, heartbeatIntervalMs);
  const maxBeats = Math.ceil(maxMs / interval) + 1; // +1 for stream-entry lease alignment
  return maxBeats * 2; // 2 physical writes (1 table + 1 index) on d1_write_reservations UPDATE
}

export function deriveGuardStage(effectiveUsed: number, dailyLimit: number): WriteGuardStage {
  if (dailyLimit <= 0) return 0;
  const pct = (effectiveUsed / dailyLimit) * 100;
  if (pct >= 99.5) return 99.5;
  if (pct >= 98) return 98;
  if (pct >= 95) return 95;
  if (pct >= 85) return 85;
  if (pct >= 75) return 75;
  return 0;
}
