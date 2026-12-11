import { RateLimitRepository } from '../repositories/rate-limit.repository';
import { UsageRepository } from '../repositories/usage.repository';
import { AuditRepository } from '../repositories/audit.repository';
import { AlertsRepository } from '../repositories/alerts.repository';
import type { WriteBudgetRepository } from '../repositories/write-budget.repository';
import { AlertsService } from './alerts.service';
import { SettingsService } from './settings.service';
import { HostingMetricsService } from './hosting-metrics.service';
import type { WriteBudgetService } from './write-budget.service';
import { safeLog } from '../utils/redact';
import { nowMs, utcDateString } from '../utils/time';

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
    private readonly writeBudgetService?: WriteBudgetService,
    private readonly writeBudgetRepo?: WriteBudgetRepository,
  ) {}

  async runHourly(options?: { forceDailyRetention?: boolean; now?: number }): Promise<{
    expiredRateLimitDeleted: number;
    abandonedReservationsRecovered: number;
    analyticsUpdated: boolean;
    retentionRan: boolean;
    deletedCounts: Record<string, number>;
  }> {
    const now = options?.now ?? nowMs();
    let expiredRateLimitDeleted = 0;
    let abandonedReservationsRecovered = 0;
    let analyticsUpdated = false;
    const deletedCounts: Record<string, number> = {};

    try {
      if (this.writeBudgetService) {
        const recovery = await this.writeBudgetService.recoverExpiredReservations(now, 10);
        abandonedReservationsRecovered = recovery.recoveredCount;
      }
    } catch (err) {
      safeLog('warn', 'cron_reservation_recovery_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }

    let budgetStatus: Awaited<ReturnType<WriteBudgetService['getBudgetStatus']>> | null = null;
    try {
      if (this.writeBudgetService) {
        budgetStatus = await this.writeBudgetService.getBudgetStatus(now);
      }
    } catch {
      budgetStatus = null;
    }

    try {
      const rlBatch = budgetStatus?.guardEnabled ? Math.min(5000, Math.max(50, Math.floor((budgetStatus.dailyLimit * 0.05) / 3))) : 5000;
      expiredRateLimitDeleted = await this.rateLimitRepo.deleteExpired(now, rlBatch);
      if (budgetStatus?.guardEnabled && this.writeBudgetRepo && expiredRateLimitDeleted > 0) {
        await this.writeBudgetRepo.incrementDirectWrites({
          utcDate: utcDateString(now),
          observedDelta: expiredRateLimitDeleted * 3 + 1,
          estimatedDelta: expiredRateLimitDeleted * 3 + 1,
          now,
        });
      }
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
    const retentionBlockedByBudget = Boolean(
      (this.writeBudgetService && budgetStatus === null) ||
      (budgetStatus?.guardEnabled && budgetStatus.stage >= 75),
    );
    const shouldRunRetention =
      Boolean(options?.forceDailyRetention || utcHour === 0) && !retentionBlockedByBudget;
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

        // Cap midnight retention deletes when guard is enabled so cleanup stays <= 10% of daily limit
        const maxRetentionWrites = budgetStatus?.guardEnabled
          ? Math.max(100, Math.floor(budgetStatus.dailyLimit * 0.1))
          : Number.POSITIVE_INFINITY;
        let remainingRetentionWrites = maxRetentionWrites;

        const batchForWeight = (weight: number): number => {
          if (!Number.isFinite(remainingRetentionWrites)) return 5000;
          return Math.max(0, Math.min(5000, Math.floor(remainingRetentionWrites / weight)));
        };

        const usageBatch = batchForWeight(7);
        deletedCounts.usage_events = usageBatch > 0 ? await this.usageRepo.deleteOldUsageEvents(now - usageDays * DAY_MS, usageBatch) : 0;
        remainingRetentionWrites -= deletedCounts.usage_events * 7;

        const gwBatch = batchForWeight(4);
        deletedCounts.gateway_requests = gwBatch > 0 ? await this.usageRepo.deleteOldGatewayRequests(now - gwReqDays * DAY_MS, gwBatch) : 0;
        remainingRetentionWrites -= deletedCounts.gateway_requests * 4;

        const hostBatch = batchForWeight(3);
        deletedCounts.hosting_metrics = hostBatch > 0 ? await this.usageRepo.deleteOldHostingMetrics(now - hostingDays * DAY_MS, hostBatch) : 0;
        remainingRetentionWrites -= deletedCounts.hosting_metrics * 3;

        const auditBatch = batchForWeight(4);
        deletedCounts.audit_events = auditBatch > 0 ? await this.auditRepo.deleteOld(now - auditDays * DAY_MS, auditBatch) : 0;
        remainingRetentionWrites -= deletedCounts.audit_events * 4;

        const alertBatch = batchForWeight(4);
        deletedCounts.alert_events = alertBatch > 0 ? await this.alertsRepo.deleteOldResolved(now - alertsDays * DAY_MS, alertBatch) : 0;
        remainingRetentionWrites -= deletedCounts.alert_events * 4;

        const quotaBatch = batchForWeight(3);
        deletedCounts.quota_snapshots = quotaBatch > 0 ? await this.usageRepo.deleteOldQuotaSnapshots(now - 7 * DAY_MS, quotaBatch) : 0;
        remainingRetentionWrites -= deletedCounts.quota_snapshots * 3;

        if (this.writeBudgetRepo) {
          const rsvBatch = Math.min(500, batchForWeight(3));
          deletedCounts.d1_write_reservations = rsvBatch > 0
            ? await this.writeBudgetRepo.deleteOldClosedReservations(now - 7 * DAY_MS, rsvBatch)
            : 0;
          remainingRetentionWrites -= deletedCounts.d1_write_reservations * 3;
        }

        if (budgetStatus?.guardEnabled && this.writeBudgetRepo) {
          const totalWritten =
            deletedCounts.usage_events * 7 +
            deletedCounts.gateway_requests * 4 +
            deletedCounts.hosting_metrics * 3 +
            deletedCounts.audit_events * 4 +
            deletedCounts.alert_events * 4 +
            deletedCounts.quota_snapshots * 3 +
            (deletedCounts.d1_write_reservations ?? 0) * 3;
          if (totalWritten > 0) {
            await this.writeBudgetRepo.incrementDirectWrites({
              utcDate: utcDateString(now),
              observedDelta: totalWritten + 1,
              estimatedDelta: totalWritten + 1,
              now,
            });
          }
        }
      } catch (err) {
        safeLog('warn', 'cron_daily_retention_failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    return {
      expiredRateLimitDeleted,
      abandonedReservationsRecovered,
      analyticsUpdated,
      retentionRan: shouldRunRetention,
      deletedCounts,
    };
  }
}
