import type { ExtractedQuotaSnapshot } from '../adapters/adapter.interface';
import { UsageRepository, type QuotaSnapshotRow } from '../repositories/usage.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import type { AlertsService } from './alerts.service';
import { safeLog } from '../utils/redact';
import { nowMs } from '../utils/time';

export class QuotaService {
  constructor(
    private readonly usageRepo: UsageRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly alertsService?: AlertsService,
    private readonly shouldShedTelemetry?: () => Promise<boolean>,
    private readonly db?: D1Database,
  ) {}

  async saveSnapshots(
    providerId: string,
    credentialId: string,
    snapshots: ExtractedQuotaSnapshot[],
    accountId?: string | null,
  ): Promise<void> {
    if (snapshots.length === 0) return;
    if (this.shouldShedTelemetry && (await this.shouldShedTelemetry())) {
      safeLog('warn', 'd1_write_guard_shed_quota_snapshots', { providerId, credentialId });
      return;
    }

    const now = nowMs();

    if (this.db) {
      try {
        const stmts: D1PreparedStatement[] = [];
        for (const snap of snapshots) {
          stmts.push(
            this.usageRepo.prepareInsertQuotaSnapshotIfNotThrottledStatement({
              id: `qts_${crypto.randomUUID()}`,
              provider_id: providerId,
              account_id: accountId ?? null,
              credential_id: credentialId,
              metric: snap.metric,
              period: snap.period,
              limit_value: snap.limitValue,
              remaining_value: snap.remainingValue,
              reset_at: snap.resetAt,
              source: snap.source,
              observed_at: now,
            }),
          );
          if (
            this.alertsService &&
            snap.limitValue !== null &&
            snap.limitValue > 0 &&
            snap.remainingValue !== null
          ) {
            const alertStmt = await this.alertsService.prepareEvaluatePercentageThresholdStatement({
              type: 'usage_threshold',
              resourceType: 'credential',
              resourceId: credentialId,
              label: `Credential ${credentialId} (${snap.metric})`,
              usedValue: Math.max(0, snap.limitValue - snap.remainingValue),
              limitValue: snap.limitValue,
              stale: false,
              available: true,
              now,
            });
            if (alertStmt) stmts.push(alertStmt);
          }
        }
        if (stmts.length > 0) {
          await this.db.batch(stmts);
        }
        return;
      } catch (err) {
        safeLog('warn', 'quota_snapshot_write_failed', {
          providerId,
          credentialId,
          error: err instanceof Error ? err.message : 'unknown',
        });
        return;
      }
    }

    for (const snap of snapshots) {
      try {
        await this.usageRepo.insertQuotaSnapshotThrottled({
          id: `qts_${crypto.randomUUID()}`,
          provider_id: providerId,
          account_id: accountId ?? null,
          credential_id: credentialId,
          metric: snap.metric,
          period: snap.period,
          limit_value: snap.limitValue,
          remaining_value: snap.remainingValue,
          reset_at: snap.resetAt,
          source: snap.source,
          observed_at: now,
        });
        if (
          this.alertsService &&
          snap.limitValue !== null &&
          snap.limitValue > 0 &&
          snap.remainingValue !== null
        ) {
          await this.alertsService.evaluatePercentageThreshold({
            type: 'usage_threshold',
            resourceType: 'credential',
            resourceId: credentialId,
            label: `Credential ${credentialId} (${snap.metric})`,
            usedValue: Math.max(0, snap.limitValue - snap.remainingValue),
            limitValue: snap.limitValue,
            stale: false,
            available: true,
          });
        }
      } catch (err) {
        safeLog('warn', 'quota_snapshot_write_failed', {
          providerId,
          credentialId,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }
  }

  /**
   * Returns per-credential quota truth without ever combining separate credential quotas
   * into an additive pool or fabricating missing provider limits.
   */
  async listCredentialQuotas(): Promise<Array<Record<string, unknown>>> {
    const [credentials, snapshots] = await Promise.all([
      this.credentialsRepo.listAll(),
      this.usageRepo.listLatestQuotaSnapshots(),
    ]);

    const byCred = new Map<string, QuotaSnapshotRow[]>();
    for (const s of snapshots) {
      const list = byCred.get(s.credential_id) ?? [];
      list.push(s);
      byCred.set(s.credential_id, list);
    }

    return credentials.map((c) => {
      const credSnaps = byCred.get(c.id) ?? [];
      if (credSnaps.length === 0) {
        return {
          credential_id: c.id,
          provider_id: c.provider_id,
          account_id: c.account_id,
          label: c.label,
          status: 'unavailable',
          message: 'Quota not exposed by provider',
          snapshots: [],
        };
      }
      return {
        credential_id: c.id,
        provider_id: c.provider_id,
        account_id: c.account_id,
        label: c.label,
        status: 'live',
        snapshots: credSnaps.map((s) => ({
          metric: s.metric,
          period: s.period,
          limit: s.limit_value,
          remaining: s.remaining_value,
          reset_at: s.reset_at,
          reset_note: s.reset_at ? undefined : 'Reset time not reported',
          source: s.source,
          captured_account_id: s.account_id ?? null,
          observed_at: s.observed_at,
        })),
      };
    });
  }
}
