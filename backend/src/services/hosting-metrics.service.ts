import type { Env, MetricEnvelope } from '../types';
import { UsageRepository } from '../repositories/usage.repository';
import { SettingsService } from './settings.service';
import { InMemoryIpLimiter, sharedPreAuthAdminLimiter } from './rate-limit.service';
import { safeLog } from '../utils/redact';
import { dayWindowStart, nowMs } from '../utils/time';

const CLOUDFLARE_DASHBOARD_URL = 'https://dash.cloudflare.com/';

export class HostingMetricsService {
  constructor(
    private readonly usageRepo: UsageRepository,
    private readonly settingsService: SettingsService,
    private readonly env: Env,
    private readonly preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
  ) {}

  async refreshFromCloudflareAnalytics(options?: { force?: boolean }): Promise<{ updated: boolean; reason?: string }> {
    const token = this.env.CF_ANALYTICS_TOKEN?.trim();
    const accountId = this.env.CF_ACCOUNT_ID?.trim();
    const now = nowMs();

    if (!token || !accountId) {
      return { updated: false, reason: 'CF_ANALYTICS_TOKEN or CF_ACCOUNT_ID not configured' };
    }

    if (!options?.force) {
      const minIntervalSec = await this.settingsService.getNumber('metrics.refresh_interval_seconds', 60);
      const latest = await this.usageRepo.getLatestHostingMetric('worker_requests_daily').catch(() => null);
      if (latest && now - latest.observed_at < minIntervalSec * 1000) {
        return {
          updated: false,
          reason: `Skipped refresh within metrics.refresh_interval_seconds (${minIntervalSec}s) window`,
        };
      }
    }

    const dayStart = dayWindowStart(now);
    const dateStartIso = new Date(dayStart).toISOString();
    const dateEndIso = new Date(now).toISOString();

    const query = `
      query($accountTag: string!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            workersInvocationsAdaptive(limit: 1, filter: { datetime_geq: $start, datetime_leq: $end }) {
              sum {
                requests
                errors
                subrequests
              }
              quantiles {
                cpuTimeP50
              }
            }
          }
        }
      }
    `;

    try {
      const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query,
          variables: { accountTag: accountId, start: dateStartIso, end: dateEndIso },
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) {
        return { updated: false, reason: `Cloudflare Analytics API returned HTTP ${res.status}` };
      }

      const payload = (await res.json()) as {
        errors?: unknown[];
        data?: {
          viewer?: {
            accounts?: Array<{
              workersInvocationsAdaptive?: Array<{
                sum?: { requests?: number; errors?: number; subrequests?: number };
                quantiles?: { cpuTimeP50?: number };
              }>;
            }>;
          };
        };
      };

      if (payload.errors && payload.errors.length > 0) {
        return { updated: false, reason: 'Cloudflare Analytics GraphQL returned errors' };
      }

      const item = payload.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive?.[0];
      if (!item?.sum) {
        return { updated: false, reason: 'No Cloudflare Workers analytics data returned for period' };
      }

      const metrics: Array<{ name: string; value: number | null; unit: string }> = [
        { name: 'worker_requests_daily', value: item.sum.requests ?? null, unit: 'requests' },
        { name: 'worker_errors_daily', value: item.sum.errors ?? null, unit: 'errors' },
        { name: 'worker_subrequests_daily', value: item.sum.subrequests ?? null, unit: 'subrequests' },
        { name: 'worker_cpu_p50_us', value: item.quantiles?.cpuTimeP50 ?? null, unit: 'us' },
      ];

      for (const m of metrics) {
        if (m.value !== null) {
          await this.usageRepo.insertHostingMetric({
            id: `hmt_${crypto.randomUUID()}`,
            metric_name: m.name,
            metric_value: m.value,
            unit: m.unit,
            status: 'cloudflare_reported',
            source: 'cloudflare_api',
            coverage: 'account_wide',
            period_start: dayStart,
            period_end: now,
            observed_at: now,
            note: null,
          });
        }
      }

      return { updated: true };
    } catch (err) {
      safeLog('warn', 'cf_analytics_refresh_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      return { updated: false, reason: 'Cloudflare Analytics API fetch failed' };
    }
  }

  async getHostingReport(): Promise<Record<string, unknown>> {
    const now = nowMs();
    const dayStart = dayWindowStart(now);
    const staleAfterMs = (await this.settingsService.getNumber('metrics.local_stale_after_seconds', 120)) * 1000;
    const cfStaleAfterMs = 7_200_000; // 2 hours for hourly cron analytics

    const [planWorkers, planD1, planKv] = await Promise.all([
      this.settingsService.getAll().then((s) => s['plan.workers'] ?? { name: 'Free', verified: false }),
      this.settingsService.getAll().then((s) => s['plan.d1'] ?? { name: 'Free', verified: false }),
      this.settingsService.getAll().then((s) => s['plan.kv'] ?? { name: 'Free', verified: false }),
    ]);

    const cfWorkerReq = await this.readCloudflareMetricEnvelope('worker_requests_daily', 'requests', now, cfStaleAfterMs);
    const cfWorkerErr = await this.readCloudflareMetricEnvelope('worker_errors_daily', 'errors', now, cfStaleAfterMs);
    const cfWorkerSubrequests = await this.readCloudflareMetricEnvelope(
      'worker_subrequests_daily',
      'subrequests',
      now,
      cfStaleAfterMs,
    );
    const cfWorkerCpu = await this.readCloudflareMetricEnvelope('worker_cpu_p50_us', 'us', now, cfStaleAfterMs);

    let localGatewayRequests: MetricEnvelope;
    try {
      const gwSummary = await this.usageRepo.getTodayGatewaySummary(dayStart);
      const isStale =
        gwSummary.latestRequestAt !== null && now - gwSummary.latestRequestAt > staleAfterMs;
      localGatewayRequests = {
        value: gwSummary.gatewayRequests,
        unit: 'requests',
        source: 'local_d1_observed',
        status: isStale ? 'stale' : 'locally_observed',
        coverage: 'accepted_gateway_requests',
        observed_at: gwSummary.latestRequestAt ?? now,
        period: 'day',
        stale: isStale,
        note: 'RelayNest D1 ledger only (excludes rate-limited rejections and non-gateway Worker calls); not official Cloudflare account usage.',
      };
    } catch {
      localGatewayRequests = {
        value: null,
        unit: 'requests',
        source: 'local_d1_observed',
        status: 'unavailable',
        coverage: 'accepted_gateway_requests',
        observed_at: null,
        period: 'day',
        stale: true,
        note: 'D1 query failed.',
      };
    }

    const memDiag = this.preAuthLimiter.getDiagnostics();
    const preAuthMemDiagnostic: MetricEnvelope = {
      value: memDiag.totalPreAuthSeen > 0 ? memDiag.totalPreAuthSeen : null,
      unit: 'requests',
      source: 'local_memory_observed',
      status: memDiag.totalPreAuthSeen > 0 ? 'temporary' : 'unavailable',
      coverage: 'single_isolate_pre_auth_only',
      observed_at: memDiag.totalPreAuthSeen > 0 ? now : null,
      stale: false,
      note: `Per-isolate in-memory counter since ${new Date(memDiag.isolateStartedAt).toISOString()}; resets on eviction/deploy and cannot be aggregated.`,
    };

    const d1RowsWritten: MetricEnvelope = {
      value: null,
      unit: 'rows',
      source: 'local_memory_observed',
      status: 'unavailable',
      coverage: 'relaynest_observed_only',
      observed_at: null,
      stale: false,
      note: 'Authoritative D1 row writes are only available from the Cloudflare dashboard/API.',
    };

    const kvOps: MetricEnvelope = {
      value: null,
      unit: 'ops',
      source: 'local_memory_observed',
      status: 'unavailable',
      coverage: 'relaynest_observed_only',
      observed_at: null,
      stale: false,
      note: 'Authoritative KV operations are only available from the Cloudflare dashboard/API.',
    };

    return {
      cloudflare_dashboard_url: CLOUDFLARE_DASHBOARD_URL,
      analytics_configured: Boolean(this.env.CF_ANALYTICS_TOKEN && this.env.CF_ACCOUNT_ID),
      worker_requests: cfWorkerReq,
      worker_errors: cfWorkerErr,
      worker_subrequests_daily: cfWorkerSubrequests,
      worker_cpu_p50_us: cfWorkerCpu,
      gateway_requests: localGatewayRequests,
      d1_rows_written: d1RowsWritten,
      kv_operations: kvOps,
      isolate_pre_auth_diagnostic: preAuthMemDiagnostic,
      plan: {
        workers: planWorkers,
        d1: planD1,
        kv: planKv,
      },
    };
  }

  private async readCloudflareMetricEnvelope(
    metricName: string,
    unit: string,
    now: number,
    staleAfterMs: number,
  ): Promise<MetricEnvelope> {
    try {
      const row = await this.usageRepo.getLatestHostingMetric(metricName);
      if (!row || row.metric_value === null) {
        return {
          value: null,
          unit,
          source: 'cloudflare_api',
          status: 'unavailable',
          coverage: 'account_wide',
          observed_at: null,
          stale: false,
          note: 'Data unavailable; check Cloudflare dashboard.',
        };
      }
      const isStale = now - row.observed_at > staleAfterMs;
      return {
        value: row.metric_value,
        unit: row.unit,
        source: 'cloudflare_api',
        status: isStale ? 'stale' : 'cloudflare_reported',
        coverage: row.coverage,
        observed_at: row.observed_at,
        period: 'day',
        stale: isStale,
        note: isStale ? 'Cached Cloudflare Analytics data may be delayed.' : row.note ?? undefined,
      };
    } catch {
      return {
        value: null,
        unit,
        source: 'cloudflare_api',
        status: 'unavailable',
        coverage: 'account_wide',
        observed_at: null,
        stale: true,
      };
    }
  }
}
