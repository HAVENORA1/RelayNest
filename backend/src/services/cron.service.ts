import { RateLimitRepository } from '../repositories/rate-limit.repository';
import { UsageRepository } from '../repositories/usage.repository';
import { AuditRepository } from '../repositories/audit.repository';
import { AlertsRepository } from '../repositories/alerts.repository';
import { AlertsService } from './alerts.service';
import { SettingsService } from './settings.service';
import { HostingMetricsService } from './hosting-metrics.service';
import { safeLog } from '../utils/redact';
import { nowMs } from '../utils/time';

const DAY_MS = 86_400_000;

export class CronService {
  constructor(
    private readonly rateLimitRepo: RateLimitRepository,
    private readonly usageRepo: UsageRepository,
    private readonly auditRepo: AuditRepository,
    private readonly alertsRepo: AlertsRepository,
    private readonly settingsService: SettingsService,
    private readonly hostingMetricsService: HostingMetricsService,
    private readonly alertsService?: AlertsService,
  ) {}

  async runHourly(options?: { forceDailyRetention?: boolean; now?: number }): Promise<{
    expiredRateLimitDeleted: number;
    analyticsUpdated: boolean;
    retentionRan: boolean;
    deletedCounts: Record<string, number>;
  }> {
    const now = options?.now ?? nowMs();
    let expiredRateLimitDeleted = 0;
    let analyticsUpdated = false;
    const deletedCounts: Record<string, number> = {};

    try {
      expiredRateLimitDeleted = await this.rateLimitRepo.deleteExpired(now);
    } catch (err) {
      safeLog('warn', 'cron_rate_limit_cleanup_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }

    try {
      const refresh = await this.hostingMetricsService.refreshFromCloudflareAnalytics();
      analyticsUpdated = refresh.updated;
    } catch (err) {
      safeLog('warn', 'cron_analytics_refresh_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }

    if (this.alertsService) {
      try {
        const report = await this.hostingMetricsService.getHostingReport();
        const wr = report.worker_requests as {
          value: number | null;
          status: string;
          stale?: boolean;
        };
        const workersPlan = (report.plan as { workers?: { requests_per_day?: number } })?.workers;
        if (
          wr &&
          wr.status === 'cloudflare_reported' &&
          !wr.stale &&
          typeof wr.value === 'number' &&
          typeof workersPlan?.requests_per_day === 'number' &&
          workersPlan.requests_per_day > 0
        ) {
          await this.alertsService.evaluatePercentageThreshold({
            type: 'hosting_threshold',
            resourceType: 'worker',
            resourceId: 'cloudflare_workers',
            label: 'Cloudflare Workers Daily Requests',
            usedValue: wr.value,
            limitValue: workersPlan.requests_per_day,
            stale: false,
            available: true,
          });
        }
      } catch (err) {
        safeLog('warn', 'cron_threshold_alert_eval_failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    const utcHour = new Date(now).getUTCHours();
    const shouldRunRetention = options?.forceDailyRetention || utcHour === 0;
    if (shouldRunRetention) {
      try {
        const [
          usageDays,
          gwReqDays,
          hostingDays,
          auditDays,
          alertsDays,
        ] = await Promise.all([
          this.settingsService.getNumber('usage.retention_days', 90),
          this.settingsService.getNumber('gateway_requests.retention_days', 90),
          this.settingsService.getNumber('hosting_metrics.retention_days', 30),
          this.settingsService.getNumber('audit.retention_days', 180),
          this.settingsService.getNumber('alerts.retention_days', 90),
        ]);

        deletedCounts.usage_events = await this.usageRepo.deleteOldUsageEvents(now - usageDays * DAY_MS);
        deletedCounts.gateway_requests = await this.usageRepo.deleteOldGatewayRequests(now - gwReqDays * DAY_MS);
        deletedCounts.hosting_metrics = await this.usageRepo.deleteOldHostingMetrics(now - hostingDays * DAY_MS);
        deletedCounts.audit_events = await this.auditRepo.deleteOld(now - auditDays * DAY_MS);
        deletedCounts.alert_events = await this.alertsRepo.deleteOldResolved(now - alertsDays * DAY_MS);
        deletedCounts.quota_snapshots = await this.usageRepo.deleteOldQuotaSnapshots(now - 7 * DAY_MS);
      } catch (err) {
        safeLog('warn', 'cron_daily_retention_failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    return {
      expiredRateLimitDeleted,
      analyticsUpdated,
      retentionRan: shouldRunRetention,
      deletedCounts,
    };
  }
}
