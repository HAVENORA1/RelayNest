import { UsageRepository, type GatewayRequestRow, type UsageEventRow } from '../repositories/usage.repository';
import { safeLog } from '../utils/redact';
import { utcDateString } from '../utils/time';

export class UsageService {
  constructor(private readonly usageRepo: UsageRepository) {}

  async recordGatewayRequestBestEffort(row: GatewayRequestRow): Promise<void> {
    try {
      await this.usageRepo.insertGatewayRequest(row);
    } catch (err) {
      safeLog('warn', 'gateway_request_ledger_write_failed', {
        requestId: row.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async recordAttemptBestEffort(
    event: UsageEventRow,
    isRateLimit: boolean,
    options?: { skipEventInsert?: boolean },
  ): Promise<void> {
    try {
      await this.usageRepo.recordAttemptAndDaily(
        event,
        utcDateString(event.created_at),
        isRateLimit,
        options,
      );
    } catch (err) {
      safeLog('warn', 'usage_attempt_write_failed', {
        requestId: event.request_id,
        attemptNo: event.attempt_no,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async summarize(groupBy: 'provider' | 'model' | 'credential' | 'day', sinceMs?: number) {
    const rows = await this.usageRepo.summarizeUsage(groupBy, sinceMs);
    return {
      group_by: groupBy,
      source: 'local_d1_observed',
      coverage: groupBy === 'model' ? 'provider_attempts_usage_events' : 'provider_attempts_usage_daily',
      items: rows,
    };
  }

  async listEvents(limit = 50, cursorCreatedAt?: number) {
    const rows = await this.usageRepo.listUsageEvents(limit, cursorCreatedAt);
    const nextCursor = rows.length === limit ? String(rows[rows.length - 1]!.created_at) : null;
    return {
      items: rows,
      next_cursor: nextCursor,
    };
  }
}
