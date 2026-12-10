import type { Env, GatewayClientContext } from '../types';
import { KeysRepository } from '../repositories/keys.repository';
import { constantTimeEqual, sha256Hex } from '../utils/crypto';
import { RelayNestError } from '../utils/errors';

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1]! : null;
}

export class AuthService {
  constructor(private readonly keysRepo: KeysRepository) {}

  async authenticateGateway(authHeader: string | undefined): Promise<GatewayClientContext> {
    const token = extractBearerToken(authHeader);
    if (!token || !token.startsWith('rn_') || token.length < 16) {
      throw new RelayNestError({
        httpStatus: 401,
        code: 'invalid_api_key',
        message: 'Missing or invalid RelayNest API key.',
        type: 'authentication_error',
        retryable: false,
      });
    }

    const hash = await sha256Hex(token);
    let client;
    try {
      client = await this.keysRepo.findByHash(hash);
    } catch {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Authentication store is temporarily unavailable.',
        type: 'api_error',
        retryable: true,
      });
    }

    if (!client || client.enabled !== 1 || client.revoked_at !== null) {
      throw new RelayNestError({
        httpStatus: 401,
        code: 'invalid_api_key',
        message: 'Missing or invalid RelayNest API key.',
        type: 'authentication_error',
        retryable: false,
      });
    }

    return {
      id: client.id,
      label: client.label,
      rateLimitPerMin: client.rate_limit_per_min,
    };
  }

  /**
   * Constant-time SHA-256 verification against OWNER_ADMIN_TOKEN_HASH Worker secret.
   * Performs ZERO D1 reads/writes.
   */
  async authenticateAdmin(authHeader: string | undefined, env: Env): Promise<void> {
    const expectedHash = (env.OWNER_ADMIN_TOKEN_HASH ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Admin authentication secret is not properly configured.',
        type: 'api_error',
        retryable: false,
      });
    }

    const token = extractBearerToken(authHeader);
    if (!token || !token.startsWith('rna_') || token.length < 16) {
      throw new RelayNestError({
        httpStatus: 401,
        code: 'unauthorized',
        message: 'Missing or invalid owner admin token.',
        type: 'authentication_error',
        retryable: false,
      });
    }

    const presentedHash = (await sha256Hex(token)).toLowerCase();
    if (!constantTimeEqual(presentedHash, expectedHash)) {
      throw new RelayNestError({
        httpStatus: 401,
        code: 'unauthorized',
        message: 'Missing or invalid owner admin token.',
        type: 'authentication_error',
        retryable: false,
      });
    }
  }
}
