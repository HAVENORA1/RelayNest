import type { MetricStatus } from '../types';
import {
  buildCompositeCursorClause,
  type PaginationCursor,
} from '../middleware/validation.middleware';
import { utcDateString } from '../utils/time';

export interface GatewayRequestRow {
  id: string;
  client_id: string;
  model_requested: string | null;
  model_resolved: string | null;
  status: 'success' | 'client_error' | 'provider_error' | 'no_provider' | 'service_error';
  http_status: number | null;
  attempts: number;
  error_code: string | null;
  duration_ms: number | null;
  created_at: number;
}

export interface UsageEventRow {
  id: string;
  request_id: string;
  attempt_no: number;
  client_id: string | null;
  provider_id: string | null;
  account_id?: string | null;
  credential_id: string | null;
  model_group_public_id: string | null;
  model_upstream_id: string | null;
  status: 'success' | 'error';
  http_status: number | null;
  error_code: string | null;
  retryable: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  token_source: 'provider_reported' | 'estimated' | 'unavailable';
  duration_ms: number | null;
  created_at: number;
}

export interface QuotaSnapshotRow {
  id: string;
  provider_id: string;
  account_id?: string | null;
  credential_id: string;
  metric: 'requests' | 'tokens';
  period: 'minute' | 'day' | 'month' | 'unknown';
  limit_value: number | null;
  remaining_value: number | null;
  reset_at: number | null;
  source: 'provider_header' | 'provider_api';
  observed_at: number;
}

export interface HostingMetricRow {
  id: string;
  metric_name: string;
  metric_value: number | null;
  unit: string;
  status: MetricStatus;
  source: string;
  coverage: string;
  period_start: number | null;
  period_end: number | null;
  observed_at: number;
  note: string | null;
}

export class UsageRepository {
  constructor(private readonly db: D1Database) {}

  async insertGatewayRequest(row: GatewayRequestRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO gateway_requests (
          id, client_id, model_requested, model_resolved, status,
          http_status, attempts, error_code, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.client_id,
        row.model_requested,
        row.model_resolved,
        row.status,
        row.http_status,
        row.attempts,
        row.error_code,
        row.duration_ms,
        row.created_at,
      )
      .run();
  }

  async recordAttemptAndDaily(
    event: UsageEventRow,
    dailyDate: string,
    isRateLimit: boolean,
    options?: { skipEventInsert?: boolean },
  ): Promise<void> {
    const isSuccess = event.status === 'success' ? 1 : 0;
    const isFailure = event.status === 'error' ? 1 : 0;
    const rateLimitInc = isRateLimit ? 1 : 0;

    const provIn = event.token_source === 'provider_reported' ? event.input_tokens ?? 0 : 0;
    const provOut = event.token_source === 'provider_reported' ? event.output_tokens ?? 0 : 0;
    const provTot = event.token_source === 'provider_reported' ? event.total_tokens ?? 0 : 0;

    const estIn = event.token_source === 'estimated' ? event.input_tokens ?? 0 : 0;
    const estOut = event.token_source === 'estimated' ? event.output_tokens ?? 0 : 0;
    const estTot = event.token_source === 'estimated' ? event.total_tokens ?? 0 : 0;

    const insertEvent = this.db
      .prepare(
        `INSERT INTO usage_events (
          id, request_id, attempt_no, client_id, provider_id, account_id, credential_id,
          model_group_public_id, model_upstream_id, status, http_status, error_code,
          retryable, input_tokens, output_tokens, total_tokens, token_source,
          duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        event.id,
        event.request_id,
        event.attempt_no,
        event.client_id,
        event.provider_id,
        event.account_id ?? null,
        event.credential_id,
        event.model_group_public_id,
        event.model_upstream_id,
        event.status,
        event.http_status,
        event.error_code,
        event.retryable,
        event.input_tokens,
        event.output_tokens,
        event.total_tokens,
        event.token_source,
        event.duration_ms,
        event.created_at,
      );

    if (event.provider_id && event.credential_id) {
      const accountId = event.account_id ?? null;
      const accountBucket = accountId ?? '__legacy_unknown__';
      const upsertDaily = this.db
        .prepare(
          `INSERT INTO usage_daily (
            date, provider_id, account_id, account_bucket, credential_id, attempts_count, success_count,
            failure_count, provider_rate_limit_count,
            provider_input_tokens, provider_output_tokens, provider_total_tokens,
            estimated_input_tokens, estimated_output_tokens, estimated_total_tokens,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(date, provider_id, account_bucket, credential_id) DO UPDATE SET
            attempts_count            = attempts_count + 1,
            success_count             = success_count + excluded.success_count,
            failure_count             = failure_count + excluded.failure_count,
            provider_rate_limit_count = provider_rate_limit_count + excluded.provider_rate_limit_count,
            provider_input_tokens     = provider_input_tokens + excluded.provider_input_tokens,
            provider_output_tokens    = provider_output_tokens + excluded.provider_output_tokens,
            provider_total_tokens     = provider_total_tokens + excluded.provider_total_tokens,
            estimated_input_tokens    = estimated_input_tokens + excluded.estimated_input_tokens,
            estimated_output_tokens   = estimated_output_tokens + excluded.estimated_output_tokens,
            estimated_total_tokens    = estimated_total_tokens + excluded.estimated_total_tokens,
            updated_at                = excluded.updated_at`,
        )
        .bind(
          dailyDate,
          event.provider_id,
          accountId,
          accountBucket,
          event.credential_id,
          isSuccess,
          isFailure,
          rateLimitInc,
          provIn,
          provOut,
          provTot,
          estIn,
          estOut,
          estTot,
          event.created_at,
        );
      if (options?.skipEventInsert) {
        await upsertDaily.run();
      } else {
        await this.db.batch([insertEvent, upsertDaily]);
      }
    } else if (!options?.skipEventInsert) {
      await insertEvent.run();
    }
  }

  async getTodayObservedUsageByCredential(dateStr: string): Promise<Map<string, number>> {
    const res = await this.db
      .prepare(
        `SELECT credential_id, COALESCE(SUM(attempts_count), 0) AS attempts_count
         FROM usage_daily
         WHERE date = ?
         GROUP BY credential_id`,
      )
      .bind(dateStr)
      .all<{ credential_id: string; attempts_count: number }>();
    const map = new Map<string, number>();
    for (const row of res.results) {
      map.set(row.credential_id, Number(row.attempts_count));
    }
    return map;
  }

  async getTodayObservedUsageByAccount(dateStr: string): Promise<Map<string, number>> {
    const res = await this.db
      .prepare(
        `SELECT account_id, COALESCE(SUM(attempts_count), 0) AS attempts_count
         FROM usage_daily
         WHERE date = ? AND account_id IS NOT NULL
         GROUP BY account_id`,
      )
      .bind(dateStr)
      .all<{ account_id: string; attempts_count: number }>();
    const map = new Map<string, number>();
    for (const row of res.results) {
      map.set(row.account_id, Number(row.attempts_count));
    }
    return map;
  }

  async getTodayGatewaySummary(startOfDayMs: number): Promise<{
    gatewayRequests: number;
    latestRequestAt: number | null;
  }> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MAX(created_at) AS latest_at
         FROM gateway_requests WHERE created_at >= ?`,
      )
      .bind(startOfDayMs)
      .first<{ cnt: number; latest_at: number | null }>();
    return {
      gatewayRequests: Number(row?.cnt ?? 0),
      latestRequestAt: row?.latest_at ? Number(row.latest_at) : null,
    };
  }

  async getTodayAttemptSummary(dateStr: string): Promise<{
    attempts: number;
    success: number;
    failure: number;
    providerInputTokens: number;
    providerOutputTokens: number;
    providerTotalTokens: number;
    estimatedInputTokens: number;
    estimatedOutputTokens: number;
    estimatedTotalTokens: number;
    latestUpdatedAt: number | null;
  }> {
    const row = await this.db
      .prepare(
        `SELECT
          COALESCE(SUM(attempts_count), 0) AS attempts,
          COALESCE(SUM(success_count), 0) AS success,
          COALESCE(SUM(failure_count), 0) AS failure,
          COALESCE(SUM(provider_input_tokens), 0) AS prov_in,
          COALESCE(SUM(provider_output_tokens), 0) AS prov_out,
          COALESCE(SUM(provider_total_tokens), 0) AS prov_tot,
          COALESCE(SUM(estimated_input_tokens), 0) AS est_in,
          COALESCE(SUM(estimated_output_tokens), 0) AS est_out,
          COALESCE(SUM(estimated_total_tokens), 0) AS est_tot,
          MAX(updated_at) AS latest_at
         FROM usage_daily WHERE date = ?`,
      )
      .bind(dateStr)
      .first<Record<string, number | null>>();

    return {
      attempts: Number(row?.attempts ?? 0),
      success: Number(row?.success ?? 0),
      failure: Number(row?.failure ?? 0),
      providerInputTokens: Number(row?.prov_in ?? 0),
      providerOutputTokens: Number(row?.prov_out ?? 0),
      providerTotalTokens: Number(row?.prov_tot ?? 0),
      estimatedInputTokens: Number(row?.est_in ?? 0),
      estimatedOutputTokens: Number(row?.est_out ?? 0),
      estimatedTotalTokens: Number(row?.est_tot ?? 0),
      latestUpdatedAt: row?.latest_at ? Number(row.latest_at) : null,
    };
  }

  async getRecentRequests(limit = 10): Promise<
    Array<{
      request_id: string;
      model_requested: string | null;
      model_resolved: string | null;
      status: string;
      http_status: number | null;
      attempts: number;
      error_code: string | null;
      duration_ms: number | null;
      created_at: number;
    }>
  > {
    const res = await this.db
      .prepare(
        `SELECT id AS request_id, model_requested, model_resolved, status,
                http_status, attempts, error_code, duration_ms, created_at
         FROM gateway_requests
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(limit)
      .all();
    return res.results as never;
  }

  async listGatewayRequests(params: {
    limit: number;
    cursor?: PaginationCursor | number;
    status?: GatewayRequestRow['status'];
    clientId?: string;
    model?: string;
    sinceMs?: number;
  }): Promise<GatewayRequestRow[]> {
    const conditions: string[] = [];
    const bindParams: unknown[] = [];

    const cursorClause = buildCompositeCursorClause(params.cursor);
    if (cursorClause.sql) {
      conditions.push(cursorClause.sql);
      bindParams.push(...cursorClause.params);
    }
    if (params.status) {
      conditions.push('status = ?');
      bindParams.push(params.status);
    }
    if (params.clientId) {
      conditions.push('client_id = ?');
      bindParams.push(params.clientId);
    }
    if (params.model) {
      conditions.push('(model_resolved = ? OR model_requested = ?)');
      bindParams.push(params.model, params.model);
    }
    if (params.sinceMs !== undefined) {
      conditions.push('created_at >= ?');
      bindParams.push(params.sinceMs);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db
      .prepare(
        `SELECT id, client_id, model_requested, model_resolved, status,
                http_status, attempts, error_code, duration_ms, created_at
         FROM gateway_requests
         ${whereClause}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(...bindParams, params.limit)
      .all<GatewayRequestRow>();
    return res.results;
  }

  async listUsageEvents(limit: number, cursor?: PaginationCursor | number): Promise<UsageEventRow[]> {
    const cursorClause = buildCompositeCursorClause(cursor);
    if (cursorClause.sql) {
      const res = await this.db
        .prepare(
          `SELECT * FROM usage_events
           WHERE ${cursorClause.sql}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .bind(...cursorClause.params, limit)
        .all<UsageEventRow>();
      return res.results;
    }
    const res = await this.db
      .prepare('SELECT * FROM usage_events ORDER BY created_at DESC, id DESC LIMIT ?')
      .bind(limit)
      .all<UsageEventRow>();
    return res.results;
  }

  async summarizeUsage(
    groupBy: 'provider' | 'model' | 'credential' | 'day',
    sinceMs?: number,
  ): Promise<Array<Record<string, unknown>>> {
    if (groupBy === 'day' || groupBy === 'provider' || groupBy === 'credential') {
      const col =
        groupBy === 'day' ? 'date' : groupBy === 'provider' ? 'provider_id' : 'credential_id';
      const sinceDate = sinceMs !== undefined ? utcDateString(sinceMs) : undefined;
      const whereClause = sinceDate !== undefined ? 'WHERE date >= ?' : '';
      const orderBy = groupBy === 'day' ? 'date DESC' : `attempts_count DESC, ${col} ASC`;
      const stmt = this.db.prepare(
        `SELECT ${col},
                SUM(attempts_count) AS attempts_count,
                SUM(success_count) AS success_count,
                SUM(failure_count) AS failure_count,
                SUM(provider_rate_limit_count) AS provider_rate_limit_count,
                SUM(provider_input_tokens) AS provider_input_tokens,
                SUM(provider_output_tokens) AS provider_output_tokens,
                SUM(provider_total_tokens) AS provider_total_tokens,
                SUM(estimated_input_tokens) AS estimated_input_tokens,
                SUM(estimated_output_tokens) AS estimated_output_tokens,
                SUM(estimated_total_tokens) AS estimated_total_tokens
         FROM usage_daily
         ${whereClause}
         GROUP BY ${col}
         ORDER BY ${orderBy}`,
      );
      const res = sinceDate !== undefined ? await stmt.bind(sinceDate).all() : await stmt.all();
      return res.results;
    }

    const sinceClause = sinceMs !== undefined ? 'WHERE created_at >= ?' : '';
    const params = sinceMs !== undefined ? [sinceMs] : [];
    const res = await this.db
      .prepare(
        `SELECT model_group_public_id,
                COUNT(*) AS attempts_count,
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failure_count,
                SUM(CASE WHEN token_source = 'provider_reported' THEN COALESCE(total_tokens, 0) ELSE 0 END) AS provider_total_tokens,
                SUM(CASE WHEN token_source = 'estimated' THEN COALESCE(total_tokens, 0) ELSE 0 END) AS estimated_total_tokens
         FROM usage_events
         ${sinceClause}
         GROUP BY model_group_public_id
         ORDER BY attempts_count DESC`,
      )
      .bind(...params)
      .all();
    return res.results;
  }

  async getLatestQuotaSnapshot(
    credentialId: string,
    metric: 'requests' | 'tokens',
  ): Promise<QuotaSnapshotRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM quota_snapshots
         WHERE credential_id = ? AND metric = ?
         ORDER BY observed_at DESC, id DESC LIMIT 1`,
      )
      .bind(credentialId, metric)
      .first<QuotaSnapshotRow>();
  }

  async insertQuotaSnapshotThrottled(row: QuotaSnapshotRow, throttleMs = 60_000): Promise<boolean> {
    const latest = await this.getLatestQuotaSnapshot(row.credential_id, row.metric);
    if (latest && row.observed_at - latest.observed_at < throttleMs) {
      return false;
    }
    await this.db
      .prepare(
        `INSERT INTO quota_snapshots (
          id, provider_id, account_id, credential_id, metric, period,
          limit_value, remaining_value, reset_at, source, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.provider_id,
        row.account_id ?? null,
        row.credential_id,
        row.metric,
        row.period,
        row.limit_value,
        row.remaining_value,
        row.reset_at,
        row.source,
        row.observed_at,
      )
      .run();
    return true;
  }

  async listLatestQuotaSnapshots(): Promise<QuotaSnapshotRow[]> {
    const res = await this.db
      .prepare(
        `SELECT q.* FROM quota_snapshots q
         INNER JOIN (
           SELECT credential_id, metric, MAX(observed_at) AS max_obs
           FROM quota_snapshots
           GROUP BY credential_id, metric
         ) latest ON q.credential_id = latest.credential_id
                 AND q.metric = latest.metric
                 AND q.observed_at = latest.max_obs
         ORDER BY q.observed_at DESC`,
      )
      .all<QuotaSnapshotRow>();
    return res.results;
  }

  async insertHostingMetric(row: HostingMetricRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO hosting_metrics (
          id, metric_name, metric_value, unit, status, source,
          coverage, period_start, period_end, observed_at, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.metric_name,
        row.metric_value,
        row.unit,
        row.status,
        row.source,
        row.coverage,
        row.period_start,
        row.period_end,
        row.observed_at,
        row.note,
      )
      .run();
  }

  async getLatestHostingMetric(metricName: string): Promise<HostingMetricRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM hosting_metrics
         WHERE metric_name = ?
         ORDER BY observed_at DESC, id DESC LIMIT 1`,
      )
      .bind(metricName)
      .first<HostingMetricRow>();
  }

  async deleteOldUsageEvents(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM usage_events
         WHERE id IN (SELECT id FROM usage_events WHERE created_at < ? LIMIT ?)`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }

  async deleteOldGatewayRequests(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM gateway_requests
         WHERE id IN (SELECT id FROM gateway_requests WHERE created_at < ? LIMIT ?)`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }

  async deleteOldQuotaSnapshots(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM quota_snapshots
         WHERE id IN (
           SELECT id FROM quota_snapshots
           WHERE observed_at < ?
             AND id NOT IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY credential_id, metric ORDER BY observed_at DESC, id DESC) AS rn
                 FROM quota_snapshots
               ) WHERE rn = 1
             )
           LIMIT ?
         )`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }

  async deleteOldHostingMetrics(cutoffMs: number, batchSize = 5000): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM hosting_metrics
         WHERE id IN (
           SELECT id FROM hosting_metrics
           WHERE observed_at < ?
             AND id NOT IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY metric_name ORDER BY observed_at DESC, id DESC) AS rn
                 FROM hosting_metrics
               ) WHERE rn = 1
             )
           LIMIT ?
         )`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }
}
