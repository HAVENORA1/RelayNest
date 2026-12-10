import { AuditRepository, type AuditEventRow } from '../repositories/audit.repository';
import { redactValue, safeLog } from '../utils/redact';
import { nowMs } from '../utils/time';

export class AuditService {
  constructor(private readonly auditRepo: AuditRepository) {}

  async record(
    action: string,
    resourceType: string,
    resourceId: string | null,
    metadata: Record<string, unknown> = {},
    actor = 'owner',
  ): Promise<void> {
    const safeMeta = redactValue(metadata);
    const row: AuditEventRow = {
      id: `aud_${crypto.randomUUID()}`,
      actor,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      safe_metadata_json: JSON.stringify(safeMeta ?? {}),
      created_at: nowMs(),
    };
    try {
      await this.auditRepo.create(row);
    } catch (err) {
      safeLog('warn', 'audit_write_failed', {
        action,
        resourceType,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async list(limit = 50, cursorCreatedAt?: number): Promise<AuditEventRow[]> {
    return this.auditRepo.list(limit, cursorCreatedAt);
  }
}
