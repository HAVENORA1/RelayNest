import { AlertsRepository, type AlertEventRow, type AlertSeverity } from '../repositories/alerts.repository';
import { SettingsService } from './settings.service';
import { safeLog } from '../utils/redact';
import { nowMs } from '../utils/time';

const ONE_HOUR_MS = 3_600_000;

export class AlertsService {
  constructor(
    private readonly alertsRepo: AlertsRepository,
    private readonly settingsService: SettingsService,
  ) {}

  prepareRaiseDedupedStatement(
    input: {
      type: string;
      severity: AlertSeverity;
      title: string;
      detail: string;
      resourceType?: string | null;
      resourceId?: string | null;
      requireProviderCooldown?: { providerId: string; now: number };
    },
    now = nowMs(),
  ): D1PreparedStatement {
    const dedupeKey = `${input.type}:${input.resourceId ?? 'global'}`;
    return this.alertsRepo.prepareCreateDedupedStatement(
      {
        id: `alt_${crypto.randomUUID()}`,
        type: input.type,
        severity: input.severity,
        title: input.title,
        detail: input.detail,
        resource_type: input.resourceType ?? null,
        resource_id: input.resourceId ?? null,
        dedupe_key: dedupeKey,
        created_at: now,
        acknowledged_at: null,
        resolved_at: null,
      },
      now - ONE_HOUR_MS,
      input.requireProviderCooldown,
    );
  }

  async prepareEvaluatePercentageThresholdStatement(input: {
    type: 'usage_threshold' | 'hosting_threshold';
    resourceType: string;
    resourceId: string;
    label: string;
    usedValue: number | null;
    limitValue: number | null;
    stale: boolean;
    available: boolean;
    now?: number;
  }): Promise<D1PreparedStatement | null> {
    if (!input.available || input.stale) return null;
    if (input.usedValue === null || input.limitValue === null || input.limitValue <= 0) return null;

    const pct = (input.usedValue / input.limitValue) * 100;
    const thresholds = await this.settingsService.getAlertThresholds();

    let severity: AlertSeverity | null = null;
    let thresholdPct = 0;
    if (pct >= thresholds.limit) {
      severity = 'limit_reached';
      thresholdPct = thresholds.limit;
    } else if (pct >= thresholds.emergency) {
      severity = 'emergency';
      thresholdPct = thresholds.emergency;
    } else if (pct >= thresholds.critical) {
      severity = 'critical';
      thresholdPct = thresholds.critical;
    } else if (pct >= thresholds.warning) {
      severity = 'warning';
      thresholdPct = thresholds.warning;
    } else if (pct >= thresholds.notice) {
      severity = 'notice';
      thresholdPct = thresholds.notice;
    }

    if (!severity) return null;

    return this.prepareRaiseDedupedStatement(
      {
        type: input.type,
        severity,
        title: `${input.label} reached ${pct.toFixed(1)}% of configured threshold`,
        detail: `RelayNest warning threshold (${thresholdPct}%) crossed: ${input.usedValue} / ${input.limitValue}.`,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
      },
      input.now ?? nowMs(),
    );
  }

  async raiseDeduped(input: {
    type: string;
    severity: AlertSeverity;
    title: string;
    detail: string;
    resourceType?: string | null;
    resourceId?: string | null;
  }): Promise<boolean> {
    const now = nowMs();
    const dedupeKey = `${input.type}:${input.resourceId ?? 'global'}`;
    try {
      const exists = await this.alertsRepo.hasRecentOpenAlert(dedupeKey, now - ONE_HOUR_MS);
      if (exists) return false;
      await this.alertsRepo.create({
        id: `alt_${crypto.randomUUID()}`,
        type: input.type,
        severity: input.severity,
        title: input.title,
        detail: input.detail,
        resource_type: input.resourceType ?? null,
        resource_id: input.resourceId ?? null,
        dedupe_key: dedupeKey,
        created_at: now,
        acknowledged_at: null,
        resolved_at: null,
      });
      return true;
    } catch (err) {
      safeLog('warn', 'alert_write_failed', {
        type: input.type,
        error: err instanceof Error ? err.message : 'unknown',
      });
      return false;
    }
  }

  /**
   * Evaluates configured warning thresholds ONLY on real, non-stale, non-unavailable values.
   * Unavailable/stale values never trigger "0%" or false alerts.
   */
  async evaluatePercentageThreshold(input: {
    type: 'usage_threshold' | 'hosting_threshold';
    resourceType: string;
    resourceId: string;
    label: string;
    usedValue: number | null;
    limitValue: number | null;
    stale: boolean;
    available: boolean;
  }): Promise<boolean> {
    if (!input.available || input.stale) return false;
    if (input.usedValue === null || input.limitValue === null || input.limitValue <= 0) return false;

    const pct = (input.usedValue / input.limitValue) * 100;
    const thresholds = await this.settingsService.getAlertThresholds();

    let severity: AlertSeverity | null = null;
    let thresholdPct = 0;
    if (pct >= thresholds.limit) {
      severity = 'limit_reached';
      thresholdPct = thresholds.limit;
    } else if (pct >= thresholds.emergency) {
      severity = 'emergency';
      thresholdPct = thresholds.emergency;
    } else if (pct >= thresholds.critical) {
      severity = 'critical';
      thresholdPct = thresholds.critical;
    } else if (pct >= thresholds.warning) {
      severity = 'warning';
      thresholdPct = thresholds.warning;
    } else if (pct >= thresholds.notice) {
      severity = 'notice';
      thresholdPct = thresholds.notice;
    }

    if (!severity) return false;

    return this.raiseDeduped({
      type: input.type,
      severity,
      title: `${input.label} reached ${pct.toFixed(1)}% of configured threshold`,
      detail: `RelayNest warning threshold (${thresholdPct}%) crossed: ${input.usedValue} / ${input.limitValue}.`,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
    });
  }

  async list(onlyOpen = false, limit = 50): Promise<AlertEventRow[]> {
    return this.alertsRepo.list(onlyOpen, limit);
  }

  async acknowledge(id: string): Promise<boolean> {
    return this.alertsRepo.acknowledge(id, nowMs());
  }

  async resolve(id: string): Promise<boolean> {
    return this.alertsRepo.resolve(id, nowMs());
  }
}
