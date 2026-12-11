import { KeysRepository, type GatewayClientRow } from '../repositories/keys.repository';
import { AuditService } from './audit.service';
import { generatePrefixedKey, sha256Hex } from '../utils/crypto';
import { RelayNestError } from '../utils/errors';
import { nowMs } from '../utils/time';

export interface MaskedKeyDto {
  id: string;
  label: string;
  key_prefix: string;
  key_last4: string;
  enabled: boolean;
  rate_limit_per_min: number | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export function toMaskedKeyDto(row: Omit<GatewayClientRow, 'key_hash'>): MaskedKeyDto {
  return {
    id: row.id,
    label: row.label,
    key_prefix: row.key_prefix,
    key_last4: row.key_last4,
    enabled: row.enabled === 1,
    rate_limit_per_min: row.rate_limit_per_min,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  };
}

export class GatewayKeyService {
  constructor(
    private readonly keysRepo: KeysRepository,
    private readonly auditService: AuditService,
  ) {}

  async list(): Promise<MaskedKeyDto[]> {
    const rows = await this.keysRepo.list();
    return rows.map(toMaskedKeyDto);
  }

  async create(input: {
    label: string;
    rate_limit_per_min?: number | null;
  }): Promise<MaskedKeyDto & { key: string }> {
    const plaintext = generatePrefixedKey('rn_');
    const keyHash = await sha256Hex(plaintext);
    const id = `key_${crypto.randomUUID()}`;
    const now = nowMs();

    const row: GatewayClientRow = {
      id,
      label: input.label,
      key_hash: keyHash,
      key_prefix: plaintext.slice(0, 7),
      key_last4: plaintext.slice(-4),
      enabled: 1,
      rate_limit_per_min: input.rate_limit_per_min ?? null,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
    };

    await this.keysRepo.create(row);
    await this.auditService.record('key.create', 'gateway_client', id, {
      label: input.label,
      key_prefix: row.key_prefix,
      key_last4: row.key_last4,
    });

    return {
      ...toMaskedKeyDto(row),
      key: plaintext,
    };
  }

  async revoke(id: string): Promise<MaskedKeyDto> {
    const existing = await this.keysRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Gateway API key not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const now = nowMs();
    await this.keysRepo.revoke(id, now);
    await this.auditService.record('key.revoke', 'gateway_client', id, {
      label: existing.label,
      key_prefix: existing.key_prefix,
      key_last4: existing.key_last4,
    });

    const updated = await this.keysRepo.findById(id);
    return toMaskedKeyDto(updated!);
  }

  async update(
    id: string,
    input: { label?: string; enabled?: boolean; rate_limit_per_min?: number | null },
  ): Promise<MaskedKeyDto> {
    const existing = await this.keysRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Gateway API key not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    if (existing.revoked_at !== null && input.enabled === true) {
      throw new RelayNestError({
        httpStatus: 409,
        code: 'conflict',
        message: 'Revoked gateway API keys cannot be re-enabled.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    await this.keysRepo.update(id, {
      label: input.label,
      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : undefined,
      rate_limit_per_min: input.rate_limit_per_min,
    });

    await this.auditService.record('key.update', 'gateway_client', id, {
      label: input.label,
      enabled: input.enabled,
      rate_limit_per_min: input.rate_limit_per_min,
    });

    const updated = await this.keysRepo.findById(id);
    return toMaskedKeyDto(updated!);
  }

  async rotate(id: string): Promise<{ revoked: MaskedKeyDto; created: MaskedKeyDto & { key: string } }> {
    const existing = await this.keysRepo.findById(id);
    if (!existing) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Gateway API key not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }

    const now = nowMs();
    const plaintext = generatePrefixedKey('rn_');
    const keyHash = await sha256Hex(plaintext);
    const newId = `key_${crypto.randomUUID()}`;

    const replacement: GatewayClientRow = {
      id: newId,
      label: existing.label,
      key_hash: keyHash,
      key_prefix: plaintext.slice(0, 7),
      key_last4: plaintext.slice(-4),
      enabled: 1,
      rate_limit_per_min: existing.rate_limit_per_min,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
    };

    await this.keysRepo.rotateAtomic(id, now, replacement);
    await this.auditService.record('key.rotate', 'gateway_client', id, {
      revoked_id: id,
      new_id: newId,
      new_prefix: replacement.key_prefix,
      new_last4: replacement.key_last4,
    });

    const revokedRow = await this.keysRepo.findById(id);
    return {
      revoked: toMaskedKeyDto(revokedRow!),
      created: {
        ...toMaskedKeyDto(replacement),
        key: plaintext,
      },
    };
  }
}
