import type { Env } from '../types';
import { computeKeyFingerprint, decryptAesGcm, encryptAesGcm } from '../utils/crypto';
import { RelayNestError } from '../utils/errors';

export class EncryptionService {
  private readonly keysByVersion = new Map<number, string>();
  private readonly activeVersion: number;

  constructor(env: Env) {
    if (env.CREDENTIAL_ENCRYPTION_KEY && env.CREDENTIAL_ENCRYPTION_KEY.trim().length > 0) {
      this.keysByVersion.set(1, env.CREDENTIAL_ENCRYPTION_KEY.trim());
    }
    if (env.CREDENTIAL_ENCRYPTION_KEY_V2 && env.CREDENTIAL_ENCRYPTION_KEY_V2.trim().length > 0) {
      this.keysByVersion.set(2, env.CREDENTIAL_ENCRYPTION_KEY_V2.trim());
    }
    const parsedActive = env.CREDENTIAL_ENCRYPTION_ACTIVE_VERSION
      ? Number(env.CREDENTIAL_ENCRYPTION_ACTIVE_VERSION)
      : 1;
    this.activeVersion = Number.isInteger(parsedActive) && parsedActive >= 1 ? parsedActive : 1;
  }

  static buildAad(providerId: string, credentialId: string): string {
    return `relaynest:credential:${providerId}:${credentialId}`;
  }

  async encryptCredential(
    plaintext: string,
    providerId: string,
    credentialId: string,
  ): Promise<{ ciphertext: string; keyVersion: number; fingerprint: string }> {
    const activeKey = this.keysByVersion.get(this.activeVersion);
    if (!activeKey) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Active credential encryption key is not configured.',
        type: 'api_error',
        retryable: false,
      });
    }
    const aad = EncryptionService.buildAad(providerId, credentialId);
    const [ciphertext, fingerprint] = await Promise.all([
      encryptAesGcm(plaintext, activeKey, aad, this.activeVersion),
      computeKeyFingerprint(plaintext),
    ]);
    return { ciphertext, keyVersion: this.activeVersion, fingerprint };
  }

  async decryptCredential(
    encryptedSecret: string,
    providerId: string,
    credentialId: string,
  ): Promise<string> {
    const aad = EncryptionService.buildAad(providerId, credentialId);
    return decryptAesGcm(encryptedSecret, this.keysByVersion, aad);
  }
}
