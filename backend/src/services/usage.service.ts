import { UsageRepository, type GatewayRequestRow, type UsageEventRow } from '../repositories/usage.repository';
import {
  sliceCompositeCursorPage,
  type PaginationCursor,
} from '../middleware/validation.middleware';
import { safeLog } from '../utils/redact';
import { utcDateString } from '../utils/time';

export class UsageService {
  constructor(private readonly usageRepo: UsageRepository) {}

  prepareGatewayRequestStatement(row: GatewayRequestRow): D1PreparedStatement {
    return this.usageRepo.prepareInsertGatewayRequestStatement(row);
  }

  prepareAttemptStatements(
    event: UsageEventRow,
    isRateLimit: boolean,
    options?: { skipEventInsert?: boolean },
  ): D1PreparedStatement[] {
    return this.usageRepo.prepareRecordAttemptStatements(
      event,
      utcDateString(event.created_at),
      isRateLimit,
      options,
    );
  }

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

  async summarize(
    groupBy: 'provider' | 'account' | 'model' | 'credential' | 'day',
    sinceMs?: number,
  ) {
    const rows = await this.usageRepo.summarizeUsage(groupBy, sinceMs);
    return {
      group_by: groupBy,
      source: 'local_d1_observed',
      coverage: groupBy === 'model' ? 'provider_attempts_usage_events' : 'provider_attempts_usage_daily',
      items: rows,
    };
  }

  async listEvents(limit = 50, cursor?: PaginationCursor | number) {
    const rows = await this.usageRepo.listUsageEvents(limit + 1, cursor);
    return sliceCompositeCursorPage(rows, limit);
  }

  async listRequests(params: {
    limit?: number;
    cursor?: PaginationCursor | number;
    status?: GatewayRequestRow['status'];
    clientId?: string;
    model?: string;
    sinceMs?: number;
  }) {
    const limit = params.limit ?? 50;
    const rows = await this.usageRepo.listGatewayRequests({
      ...params,
      limit: limit + 1,
    });
    const page = sliceCompositeCursorPage(rows, limit);
    return {
      items: page.items.map((r) => ({
        request_id: r.id,
        id: r.id,
        client_id: r.client_id,
        model_requested: r.model_requested,
        model_resolved: r.model_resolved,
        status: r.status,
        http_status: r.http_status,
        attempts: r.attempts,
        error_code: r.error_code,
        duration_ms: r.duration_ms,
        created_at: r.created_at,
      })),
      next_cursor: page.next_cursor,
    };
  }
}
