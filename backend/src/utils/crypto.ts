import { RelayNestError } from './errors';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const bin = atob(normalized + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function fromBase64(input: string): Uint8Array {
  const bin = atob(input.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Constant-time string equality check (avoids early exits on content differences). */
export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    const x = i < aBytes.length ? aBytes[i]! : 0;
    const y = i < bBytes.length ? bBytes[i]! : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

export function generatePrefixedKey(prefix: 'rn_' | 'rna_'): string {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  return `${prefix}${toBase64Url(random)}`;
}

export async function computeKeyFingerprint(secret: string): Promise<string> {
  const hash = await sha256Hex(secret);
  return `sha256:${hash.slice(0, 12)}`;
}

async function importAesGcmKey(rawBytes: Uint8Array): Promise<CryptoKey> {
  if (rawBytes.length !== 32) {
    throw new RelayNestError({
      httpStatus: 500,
      code: 'service_unavailable',
      message: 'Invalid encryption key length configured on server.',
      type: 'api_error',
      retryable: false,
    });
  }
  return crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptAesGcm(
  plaintext: string,
  base64Key: string,
  aad: string,
  keyVersion = 1,
): Promise<string> {
  const keyBytes = fromBase64(base64Key);
  const key = await importAesGcmKey(keyBytes);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(aad),
    },
    key,
    encoder.encode(plaintext),
  );

  return `v${keyVersion}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptAesGcm(
  stored: string,
  keysByVersion: Map<number, string>,
  aad: string,
): Promise<string> {
  const match = /^v(\d+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(stored);
  if (!match) {
    throw new RelayNestError({
      httpStatus: 500,
      code: 'service_unavailable',
      message: 'Stored credential format is invalid.',
      type: 'api_error',
      retryable: false,
    });
  }

  const version = Number(match[1]);
  const keyBase64 = keysByVersion.get(version);
  if (!keyBase64) {
    throw new RelayNestError({
      httpStatus: 500,
      code: 'service_unavailable',
      message: 'Required credential encryption key version is unavailable.',
      type: 'api_error',
      retryable: false,
    });
  }

  try {
    const key = await importAesGcmKey(fromBase64(keyBase64));
    const iv = fromBase64Url(match[2]!);
    const ciphertext = fromBase64Url(match[3]!);
    if (iv.length !== 12 || ciphertext.length < 16) {
      throw new Error('Invalid AES-GCM IV or tag length');
    }
    const decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(aad),
      },
      key,
      ciphertext,
    );
    return decoder.decode(decrypted);
  } catch {
    throw new RelayNestError({
      httpStatus: 500,
      code: 'service_unavailable',
      message: 'Stored credential decryption failed.',
      type: 'api_error',
      retryable: false,
    });
  }
}
