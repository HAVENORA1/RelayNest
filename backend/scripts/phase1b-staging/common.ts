export interface NodeProcessHandle {
  env: Record<string, string | undefined>;
  cwd(): string;
  exitCode?: number;
}

export function getNodeProcess(): NodeProcessHandle {
  const proc = (globalThis as unknown as { process?: NodeProcessHandle }).process;
  if (!proc) {
    throw new Error('Node process handle is unavailable in this runtime.');
  }
  return proc;
}

export const EXPECTED_STAGING_D1_NAME = 'relaynest-db-staging';
export const EXPECTED_STAGING_D1_UUID = 'fa9d6e73-3dd8-401d-84df-969e2a84912e';
export const EXPECTED_STAGING_KV_ID = 'da6b62e6f1d946bd95a5526730ad1541';

const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const SAFE_UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ALLOWED_DELETE_TABLES = new Set([
  'providers',
  'credentials',
  'fallback_groups',
  'models',
  'gateway_clients',
  'gateway_requests',
  'usage_events',
  'quota_snapshots',
  'alert_events',
  'audit_events',
  'hosting_metrics',
  'd1_write_reservations',
]);

export interface HttpResponseData {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
}

export interface HttpTransport {
  request(url: string, init: RequestInit): Promise<HttpResponseData>;
}

export interface D1Executor {
  query<T extends Record<string, unknown>>(sql: string): Promise<T[]>;
  execute(sql: string): Promise<void>;
  verifyDatabaseIdentity(expectedName: string, expectedUuid: string): Promise<void>;
}

export function createFetchHttpTransport(): HttpTransport {
  return {
    async request(url: string, init: RequestInit): Promise<HttpResponseData> {
      const res = await fetch(url, init);
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

export interface D1JsonBatch {
  success: true;
  results: Array<Record<string, unknown>>;
  meta?: Record<string, unknown>;
}

export function parseD1JsonBatches(
  rawOut: string | unknown,
  options?: { requireSingleBatch?: boolean; context?: string },
): D1JsonBatch[] {
  const ctx = options?.context ?? 'd1';
  let parsed: unknown = rawOut;
  if (typeof rawOut === 'string') {
    const trimmed = rawOut.trim();
    if (!trimmed) {
      throw new Error(`EMPTY_D1_RESPONSE (${ctx}): D1 execution returned empty output.`);
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `MALFORMED_D1_JSON (${ctx}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`UNCERTAIN_D1_RESPONSE (${ctx}): Expected non-empty JSON batch array.`);
  }
  if (options?.requireSingleBatch && parsed.length !== 1) {
    throw new Error(
      `UNCERTAIN_D1_RESPONSE (${ctx}): Expected single D1 batch, got ${parsed.length}.`,
    );
  }
  const validated: D1JsonBatch[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const batch = parsed[i];
    if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
      throw new Error(`MALFORMED_D1_BATCH (${ctx}, index ${i}): Expected batch object.`);
    }
    const rec = batch as Record<string, unknown>;
    if (rec.success !== true) {
      const errDetail = rec.error !== undefined ? redactSecrets(String(rec.error), []) : 'success !== true';
      throw new Error(`D1_BATCH_FAILED (${ctx}, index ${i}): ${errDetail}`);
    }
    if (!Array.isArray(rec.results)) {
      throw new Error(
        `UNCERTAIN_D1_RESPONSE (${ctx}, index ${i}): Batch reported success=true without results array.`,
      );
    }
    validated.push({
      success: true,
      results: rec.results as Array<Record<string, unknown>>,
      ...(rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)
        ? { meta: rec.meta as Record<string, unknown> }
        : {}),
    });
  }
  return validated;
}

export function createStrictD1ExecutorFromRunner(params: {
  databaseName: string;
  runSql: (sql: string) => Promise<string | unknown>;
  verifyDatabaseIdentity: (expectedName: string, expectedUuid: string) => Promise<void>;
}): D1Executor {
  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
      const raw = await params.runSql(sql);
      const batches = parseD1JsonBatches(raw, { requireSingleBatch: true, context: 'query' });
      return batches[0]!.results as T[];
    },
    async execute(sql: string): Promise<void> {
      const raw = await params.runSql(sql);
      parseD1JsonBatches(raw, { requireSingleBatch: false, context: 'execute' });
    },
    verifyDatabaseIdentity: params.verifyDatabaseIdentity,
  };
}

export interface KvValueSnapshot {
  exists: boolean;
  value: string | null;
  valueSha256: string | null;
  metadata: Record<string, unknown> | null;
  expiration: number | null;
}

export interface KvCleanupAdapter {
  getSnapshot(key: string): Promise<KvValueSnapshot>;
  putSnapshot(
    key: string,
    entry: { value: string; metadata?: Record<string, unknown> | null; expiration?: number | null },
  ): Promise<void>;
  delete(key: string): Promise<'deleted' | 'absent'>;
}

async function computeSha256HexLocal(value: string): Promise<string> {
  const subtle = (globalThis as unknown as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto subtle.digest() is unavailable for KV snapshot hashing.');
  }
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function normalizeKvMetadata(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`KV_METADATA_INVALID: Expected plain object KV metadata, got ${typeof raw}.`);
  }
  return structuredClone(raw as Record<string, unknown>);
}

export function normalizeKvExpiration(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new Error(
      `KV_EXPIRATION_INVALID: Expected null or non-negative safe integer KV expiration, got ${String(raw)}.`,
    );
  }
  return raw;
}

export interface KvSnapshotFingerprintInput {
  exists: boolean;
  valueSha256?: string | null;
  metadata?: Record<string, unknown> | null;
  expiration?: number | null;
}

export async function computeKvSnapshotFingerprint(input: KvSnapshotFingerprintInput): Promise<string> {
  const exists = Boolean(input.exists);
  if (!exists) {
    return computeSha256HexLocal(
      JSON.stringify({
        exists: false,
        valueSha256: null,
        metadataJson: 'null',
        expiration: null,
      }),
    );
  }
  if (typeof input.valueSha256 !== 'string' || !input.valueSha256.trim()) {
    throw new Error('KV_FINGERPRINT_INVALID: Existing KV snapshot is missing valueSha256.');
  }
  const metadata = normalizeKvMetadata(input.metadata ?? null);
  const expiration = normalizeKvExpiration(input.expiration ?? null);
  const canonical = JSON.stringify({
    exists: true,
    valueSha256: input.valueSha256,
    metadataJson: stableJson(metadata),
    expiration,
  });
  return computeSha256HexLocal(canonical);
}

export const DEFAULT_KV_MAX_JOB_DURATION_SECONDS = 600;
export const DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS = 1800;
export const DEFAULT_KV_CLEANUP_DURATION_SECONDS = 120;
export const DEFAULT_KV_SAFETY_MARGIN_SECONDS = 120;
export const CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS = 60;
export const DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS =
  DEFAULT_KV_MAX_JOB_DURATION_SECONDS +
  DEFAULT_KV_CLEANUP_DURATION_SECONDS +
  CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS +
  DEFAULT_KV_SAFETY_MARGIN_SECONDS;
export const DEFAULT_KV_MAX_LIST_PAGES = 20;

export interface KvExpirationPreflightOptions {
  maxJobDurationSeconds?: number;
  cleanupDurationSeconds?: number;
  safetyMarginSeconds?: number;
  cloudflareMinWindowSeconds?: number;
  nowMs?: number;
}

export interface KvExpirationPreflightDecision {
  key: string;
  exists: boolean;
  expiration: number | null;
  nowSec: number;
  remainingSeconds: number | null;
  minRequiredSeconds: number;
  cloudflareMinWindowSeconds: number;
  sufficient: boolean;
  reason: string;
}

function assertNonNegativeIntParam(val: number, name: string): number {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`KV_PREFLIGHT_CONFIG_INVALID: "${name}" must be a non-negative safe integer, got ${String(val)}.`);
  }
  return val;
}

export function evaluateKvExpirationPreflight(params: {
  key: string;
  exists: boolean;
  expiration?: number | null;
} & KvExpirationPreflightOptions): KvExpirationPreflightDecision {
  const maxJobDurationSeconds = assertNonNegativeIntParam(
    params.maxJobDurationSeconds ?? DEFAULT_KV_MAX_JOB_DURATION_SECONDS,
    'maxJobDurationSeconds',
  );
  const cleanupDurationSeconds = assertNonNegativeIntParam(
    params.cleanupDurationSeconds ?? DEFAULT_KV_CLEANUP_DURATION_SECONDS,
    'cleanupDurationSeconds',
  );
  const safetyMarginSeconds = assertNonNegativeIntParam(
    params.safetyMarginSeconds ?? DEFAULT_KV_SAFETY_MARGIN_SECONDS,
    'safetyMarginSeconds',
  );
  const cloudflareMinWindowSeconds = assertNonNegativeIntParam(
    params.cloudflareMinWindowSeconds ?? CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS,
    'cloudflareMinWindowSeconds',
  );
  const minRequiredSeconds =
    maxJobDurationSeconds + cleanupDurationSeconds + cloudflareMinWindowSeconds + safetyMarginSeconds;

  const nowMs = params.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error(`KV_PREFLIGHT_CONFIG_INVALID: Invalid nowMs ${String(nowMs)}.`);
  }
  const nowSec = Math.ceil(nowMs / 1000);
  const normExp = params.exists ? normalizeKvExpiration(params.expiration ?? null) : null;

  if (!params.exists) {
    return {
      key: params.key,
      exists: false,
      expiration: null,
      nowSec,
      remainingSeconds: null,
      minRequiredSeconds,
      cloudflareMinWindowSeconds,
      sufficient: true,
      reason: 'KEY_ABSENT',
    };
  }
  if (normExp === null) {
    return {
      key: params.key,
      exists: true,
      expiration: null,
      nowSec,
      remainingSeconds: null,
      minRequiredSeconds,
      cloudflareMinWindowSeconds,
      sufficient: true,
      reason: 'NO_EXPIRATION',
    };
  }

  const remainingSeconds = normExp - nowSec;
  if (remainingSeconds <= 0) {
    return {
      key: params.key,
      exists: true,
      expiration: normExp,
      nowSec,
      remainingSeconds,
      minRequiredSeconds,
      cloudflareMinWindowSeconds,
      sufficient: false,
      reason: 'ALREADY_EXPIRED',
    };
  }
  if (remainingSeconds <= cloudflareMinWindowSeconds) {
    return {
      key: params.key,
      exists: true,
      expiration: normExp,
      nowSec,
      remainingSeconds,
      minRequiredSeconds,
      cloudflareMinWindowSeconds,
      sufficient: false,
      reason: 'WITHIN_CLOUDFLARE_60S_WINDOW',
    };
  }
  if (remainingSeconds < minRequiredSeconds) {
    return {
      key: params.key,
      exists: true,
      expiration: normExp,
      nowSec,
      remainingSeconds,
      minRequiredSeconds,
      cloudflareMinWindowSeconds,
      sufficient: false,
      reason: 'INSUFFICIENT_REMAINING_LIFETIME',
    };
  }

  return {
    key: params.key,
    exists: true,
    expiration: normExp,
    nowSec,
    remainingSeconds,
    minRequiredSeconds,
    cloudflareMinWindowSeconds,
    sufficient: true,
    reason: 'SUFFICIENT_REMAINING_LIFETIME',
  };
}

export async function computeCanonicalKvMetadataSha256(
  metadata: Record<string, unknown> | null | undefined,
): Promise<string> {
  return computeSha256HexLocal(stableJson(normalizeKvMetadata(metadata ?? null)));
}

export function createCloudflareKvAdapter(params: {
  accountId: string;
  kvNamespaceId: string;
  apiToken: string;
  transport?: HttpTransport;
  maxListPages?: number;
  now?: () => number;
}): KvCleanupAdapter {
  const transport = params.transport ?? createFetchHttpTransport();
  const maxListPages = params.maxListPages ?? DEFAULT_KV_MAX_LIST_PAGES;
  if (!Number.isSafeInteger(maxListPages) || maxListPages < 1) {
    throw new Error(`KV_CONFIG_INVALID: maxListPages must be a positive safe integer, got ${String(maxListPages)}.`);
  }
  const nowFn = params.now ?? (() => Date.now());
  const nsBaseUrl = `https://api.cloudflare.com/client/v4/accounts/${params.accountId}/storage/kv/namespaces/${params.kvNamespaceId}`;
  const valuesBaseUrl = `${nsBaseUrl}/values`;

  return {
    async getSnapshot(key: string): Promise<KvValueSnapshot> {
      const encoded = encodeURIComponent(key);
      const valRes = await transport.request(`${valuesBaseUrl}/${encoded}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${params.apiToken}` },
      });
      if (valRes.status === 404) {
        return {
          exists: false,
          value: null,
          valueSha256: null,
          metadata: null,
          expiration: null,
        };
      }
      if (valRes.status !== 200) {
        throw new Error(`KV_READ_FAILED: Cloudflare KV GET "${key}" failed with HTTP ${valRes.status}.`);
      }

      // Inspect key listing for expiration & metadata (KV:Read) strictly fail-closed
      let metadata: Record<string, unknown> | null = null;
      let expiration: number | null = null;
      let cursor: string | null = null;
      let foundExactKey = false;
      let paginationCompleted = false;
      const seenCursors = new Set<string>();

      for (let page = 0; page < maxListPages; page += 1) {
        const listUrl = `${nsBaseUrl}/keys?prefix=${encoded}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const listRes = await transport.request(listUrl, {
          method: 'GET',
          headers: { authorization: `Bearer ${params.apiToken}` },
        });
        if (
          listRes.status !== 200 ||
          !listRes.json ||
          typeof listRes.json !== 'object' ||
          Array.isArray(listRes.json) ||
          listRes.json.success !== true ||
          !Array.isArray(listRes.json.result)
        ) {
          throw new Error(
            `KV_METADATA_READ_FAILED: Cloudflare KV keys listing failed reading metadata for "${key}" (HTTP ${listRes.status}).`,
          );
        }

        const rawInfo = listRes.json.result_info;
        let nextCursor: string | null = null;
        if (rawInfo !== undefined) {
          if (!rawInfo || typeof rawInfo !== 'object' || Array.isArray(rawInfo)) {
            throw new Error(
              `KV_METADATA_READ_FAILED: Malformed result_info in Cloudflare KV keys listing for "${key}".`,
            );
          }
          const infoObj = rawInfo as Record<string, unknown>;
          if (infoObj.count !== undefined && (typeof infoObj.count !== 'number' || !Number.isSafeInteger(infoObj.count) || infoObj.count < 0)) {
            throw new Error(
              `KV_METADATA_READ_FAILED: Invalid result_info.count in Cloudflare KV keys listing for "${key}".`,
            );
          }
          if (infoObj.cursor !== undefined && infoObj.cursor !== null) {
            if (typeof infoObj.cursor !== 'string') {
              throw new Error(
                `KV_METADATA_READ_FAILED: Non-string continuation cursor in Cloudflare KV keys listing for "${key}".`,
              );
            }
            nextCursor = infoObj.cursor.length > 0 ? infoObj.cursor : null;
          }
        }

        const entries = listRes.json.result as unknown[];
        let exact: Record<string, unknown> | null = null;
        for (const item of entries) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error(
              `KV_METADATA_READ_FAILED: Malformed non-object entry in Cloudflare KV keys listing for "${key}".`,
            );
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec.name !== 'string' || rec.name.length === 0) {
            throw new Error(
              `KV_METADATA_READ_FAILED: Malformed entry missing string name in Cloudflare KV keys listing for "${key}".`,
            );
          }
          if (rec.name === key && exact === null) {
            exact = rec;
          }
        }

        if (exact) {
          if (exact.expiration !== undefined && exact.expiration !== null) {
            if (typeof exact.expiration !== 'number' || !Number.isSafeInteger(exact.expiration) || exact.expiration < 0) {
              throw new Error(`KV_METADATA_INVALID: Invalid expiration on "${key}": ${String(exact.expiration)}`);
            }
            expiration = exact.expiration;
          }
          metadata = normalizeKvMetadata(exact.metadata);
          foundExactKey = true;
          paginationCompleted = true;
          break;
        }

        if (!nextCursor) {
          paginationCompleted = true;
          break;
        }
        if (seenCursors.has(nextCursor)) {
          throw new Error(
            `KV_METADATA_READ_FAILED: Duplicate continuation cursor detected in Cloudflare KV keys listing for "${key}".`,
          );
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      if (!paginationCompleted) {
        throw new Error(
          `KV_METADATA_READ_FAILED: Cloudflare KV keys listing for "${key}" reached max page limit (${maxListPages}) with continuation cursor still present; refusing incomplete metadata.`,
        );
      }
      if (!foundExactKey) {
        throw new Error(
          `KV_METADATA_READ_FAILED: Cloudflare KV keys listing for "${key}" completed pagination without locating exact key after HTTP 200 value read; refusing incomplete metadata.`,
        );
      }

      const valueSha256 = await computeSha256HexLocal(valRes.text);
      return {
        exists: true,
        value: valRes.text,
        valueSha256,
        metadata,
        expiration,
      };
    },

    async putSnapshot(
      key: string,
      entry: { value: string; metadata?: Record<string, unknown> | null; expiration?: number | null },
    ): Promise<void> {
      const encoded = encodeURIComponent(key);
      const nowSec = Math.ceil(nowFn() / 1000);
      let query = '';
      if (entry.expiration !== null && entry.expiration !== undefined) {
        if (!Number.isSafeInteger(entry.expiration) || entry.expiration <= nowSec + CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS) {
          throw new Error(
            `KV_RESTORE_FAILED: Original KV expiration (${String(entry.expiration)}) for "${key}" is expired or within Cloudflare ${CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS}s minimum window; cannot faithfully restore TTL.`,
          );
        }
        query = `?expiration=${entry.expiration}`;
      }

      const targetUrl = `${valuesBaseUrl}/${encoded}${query}`;
      if (entry.metadata !== null && entry.metadata !== undefined) {
        const metadataJson = JSON.stringify(entry.metadata);
        let boundary = `----relaynestKv${Math.random().toString(16).slice(2)}${Date.now()}`;
        while (entry.value.includes(boundary) || metadataJson.includes(boundary)) {
          boundary = `${boundary}x`;
        }
        const body =
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="value"\r\n\r\n` +
          `${entry.value}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="metadata"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${metadataJson}\r\n` +
          `--${boundary}--\r\n`;
        const putRes = await transport.request(targetUrl, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${params.apiToken}`,
            'content-type': `multipart/form-data; boundary=${boundary}`,
          },
          body,
        });
        if (putRes.status < 200 || putRes.status >= 300) {
          throw new Error(`KV_RESTORE_FAILED: Cloudflare KV PUT "${key}" failed with HTTP ${putRes.status}.`);
        }
        return;
      }

      const putRes = await transport.request(targetUrl, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${params.apiToken}`,
          'content-type': 'text/plain; charset=utf-8',
        },
        body: entry.value,
      });
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(`KV_RESTORE_FAILED: Cloudflare KV PUT "${key}" failed with HTTP ${putRes.status}.`);
      }
    },

    async delete(key: string): Promise<'deleted' | 'absent'> {
      const res = await transport.request(`${valuesBaseUrl}/${encodeURIComponent(key)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${params.apiToken}` },
      });
      if (res.status === 200) return 'deleted';
      if (res.status === 404) return 'absent';
      throw new Error(`KV_DELETE_FAILED: Cloudflare KV DELETE "${key}" failed with HTTP ${res.status}.`);
    },
  };
}

export function createWranglerD1Executor(params: {
  databaseName: string;
  accountId: string;
  apiToken: string;
  cwd?: string;
}): D1Executor {
  const proc = getNodeProcess();
  const runSql = async (sql: string): Promise<string> => {
    const modName = 'node:child_process';
    const { execFile } = (await import(modName)) as {
      execFile: (
        file: string,
        args: readonly string[],
        options: {
          cwd?: string;
          env?: Record<string, string | undefined>;
          encoding: 'utf8';
          timeout?: number;
        },
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => void;
    };
    return new Promise<string>((resolve, reject) => {
      execFile(
        'pnpm',
        [
          'exec',
          'wrangler',
          'd1',
          'execute',
          params.databaseName,
          '--remote',
          '--env',
          'staging',
          '--json',
          '--command',
          sql,
        ],
        {
          cwd: params.cwd ?? proc.cwd(),
          env: {
            ...proc.env,
            CLOUDFLARE_ACCOUNT_ID: params.accountId,
            CLOUDFLARE_API_TOKEN: params.apiToken,
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr ? `${err.message}: ${stderr}` : err.message;
            reject(new Error(`wrangler d1 execute failed: ${detail}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
  };

  return createStrictD1ExecutorFromRunner({
    databaseName: params.databaseName,
    runSql,
    async verifyDatabaseIdentity(expectedName: string, expectedUuid: string): Promise<void> {
      if (params.databaseName !== expectedName) {
        throw new Error(
          `Refusing D1 operation: configured DB "${params.databaseName}" != "${expectedName}".`,
        );
      }
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${params.accountId}/d1/database/${expectedUuid}`,
        {
          headers: { authorization: `Bearer ${params.apiToken}` },
        },
      );
      if (!res.ok) {
        throw new Error(`Cloudflare D1 metadata check failed with HTTP ${res.status}.`);
      }
      const body = (await res.json()) as {
        success?: boolean;
        result?: { name?: string; uuid?: string };
      };
      if (
        !body.success ||
        body.result?.uuid !== expectedUuid ||
        body.result?.name !== expectedName
      ) {
        throw new Error('Cloudflare D1 database identity mismatch; aborting fail-closed.');
      }
    },
  });
}

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export function redactSecrets(input: string, secretsToMask: string[]): string {
  let out = input
    .replace(/\brn_[a-zA-Z0-9_-]{8,}\b/g, 'rn_[REDACTED]')
    .replace(/\brna_[a-zA-Z0-9_-]{8,}\b/g, 'rna_[REDACTED]')
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, '[KEY_REDACTED]')
    .replace(/(authorization["']?\s*[:=]\s*["']?Bearer\s+)[^\s"',}]+/gi, '$1[REDACTED]');
  for (const s of secretsToMask) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[SECRET_REDACTED]');
    }
  }
  return out;
}

export function assertSafeId(value: string, label = 'id'): string {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Unsafe SQL identifier for ${label}: "${value}"`);
  }
  return value;
}

export function assertSafeUtcDate(dateStr: string): string {
  if (!SAFE_UTC_DATE_RE.test(dateStr)) {
    throw new Error(`Invalid UTC date format: "${dateStr}"`);
  }
  return dateStr;
}

export function sqlLit(val: string | number | null): string {
  if (val === null) return 'NULL';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`Non-finite SQL number: ${val}`);
    return String(val);
  }
  if (val.includes('\0')) throw new Error('Null byte rejected in SQL literal');
  return `'${val.replace(/'/g, "''")}'`;
}

export function extractArrayIds(items: unknown[], key = 'id'): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item && typeof item === 'object') {
      const val = (item as Record<string, unknown>)[key];
      if (typeof val === 'string' && SAFE_ID_RE.test(val)) {
        out.push(val);
      }
    }
  }
  return out;
}

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PacedAdminClientOptions {
  baseUrl: string;
  adminToken: string;
  transport: HttpTransport;
  minIntervalMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxRetryDelayMs?: number;
  requestTimeoutMs?: number;
  knownSecrets?: string[];
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  logFn?: (message: string) => void;
}

const IDEMPOTENT_TRANSPORT_RETRY_METHODS = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'PUT',
  'PATCH',
  'DELETE',
]);

export function parseRetryAfterMs(headerVal: string | null, now = Date.now()): number {
  if (!headerVal) return 0;
  const trimmed = headerVal.trim();
  if (!trimmed) return 0;
  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.ceil(numericSec * 1000);
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - now);
  }
  return 0;
}

export class PacedAdminClient {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly transport: HttpTransport;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly secretMaskList: string[];
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly logFn: (message: string) => void;
  private lastAdminCompleteMs = 0;
  private adminQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: PacedAdminClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.adminToken = opts.adminToken;
    this.transport = opts.transport;
    this.minIntervalMs = opts.minIntervalMs ?? 2600;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(10, opts.baseBackoffMs ?? 2500);
    this.maxRetryDelayMs = Math.max(50, opts.maxRetryDelayMs ?? 65_000);
    this.requestTimeoutMs = Math.max(0, opts.requestTimeoutMs ?? 30_000);
    this.secretMaskList = [opts.adminToken, ...(opts.knownSecrets ?? [])];
    this.sleepFn = opts.sleepFn ?? sleep;
    this.randomFn = opts.randomFn ?? Math.random;
    this.logFn = opts.logFn ?? ((msg) => console.error(msg));
  }

  registerSecret(secret: string): void {
    if (secret && !this.secretMaskList.includes(secret)) {
      this.secretMaskList.push(secret);
    }
  }

  private computeRetryDelayMs(attempt: number, retryAfterMs = 0): number {
    const expDelay = this.baseBackoffMs * 2 ** attempt;
    const maxJitter = Math.min(1000, Math.floor(this.baseBackoffMs * 0.25));
    const jitter = maxJitter > 0 ? Math.floor(this.randomFn() * maxJitter) : 0;
    return Math.min(this.maxRetryDelayMs, Math.max(retryAfterMs, expDelay + jitter));
  }

  private buildRequestInit(method: string, bearer: string, body?: unknown): RequestInit {
    let signal: AbortSignal | undefined;
    if (this.requestTimeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signal = AbortSignal.timeout(this.requestTimeoutMs);
    }
    return {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    };
  }

  async admin(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<HttpResponseData> {
    const upperMethod = method.trim().toUpperCase();
    const runTask = async (): Promise<HttpResponseData> => {
      let lastErrorMsg = '';
      let last429 = false;

      for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
        if (this.lastAdminCompleteMs > 0 && this.minIntervalMs > 0) {
          const elapsed = Date.now() - this.lastAdminCompleteMs;
          if (elapsed < this.minIntervalMs) {
            await this.sleepFn(this.minIntervalMs - elapsed);
          }
        }

        let res: HttpResponseData;
        try {
          res = await this.transport.request(
            `${this.baseUrl}${path}`,
            this.buildRequestInit(upperMethod, this.adminToken, body),
          );
          this.lastAdminCompleteMs = Date.now();
        } catch (err) {
          this.lastAdminCompleteMs = Date.now();
          last429 = false;
          const rawErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          lastErrorMsg = this.redact(rawErr);
          if (!IDEMPOTENT_TRANSPORT_RETRY_METHODS.has(upperMethod)) {
            throw new Error(
              this.redact(
                `ADMIN_REQUEST_FAILED: ${upperMethod} ${path} aborted without retry on non-idempotent transport/timeout error (prevents duplicate or untracked creation): ${lastErrorMsg}`,
              ),
            );
          }
          if (attempt >= this.maxRetries) {
            throw new Error(
              this.redact(
                `ADMIN_REQUEST_FAILED: ${upperMethod} ${path} failed after ${attempt + 1} attempt(s): ${lastErrorMsg}`,
              ),
            );
          }
          const delayMs = this.computeRetryDelayMs(attempt, 0);
          this.logFn(
            this.redact(
              `[PacedAdminClient] ${upperMethod} ${path} transient error on attempt ${attempt + 1}/${this.maxRetries + 1} (${lastErrorMsg}); retrying in ${delayMs}ms`,
            ),
          );
          await this.sleepFn(delayMs);
          continue;
        }

        if (res.status === 429) {
          last429 = true;
          const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
          lastErrorMsg = `HTTP 429 (retry-after=${retryAfterMs}ms)`;
          if (attempt >= this.maxRetries) {
            throw new Error(
              this.redact(
                `ADMIN_RATE_LIMIT_EXHAUSTED: ${upperMethod} ${path} received HTTP 429 across ${attempt + 1} attempt(s) (last Retry-After=${retryAfterMs}ms).`,
              ),
            );
          }
          const delayMs = this.computeRetryDelayMs(attempt, retryAfterMs);
          this.logFn(
            this.redact(
              `[PacedAdminClient] ${upperMethod} ${path} hit HTTP 429 on attempt ${attempt + 1}/${this.maxRetries + 1} (Retry-After=${retryAfterMs}ms); sleeping ${delayMs}ms`,
            ),
          );
          await this.sleepFn(delayMs);
          continue;
        }

        return res;
      }

      throw new Error(
        this.redact(
          last429
            ? `ADMIN_RATE_LIMIT_EXHAUSTED: ${upperMethod} ${path} exhausted retries.`
            : `ADMIN_REQUEST_FAILED: ${upperMethod} ${path} exhausted retries: ${lastErrorMsg}`,
        ),
      );
    };

    const next = this.adminQueue.then(runTask, runTask);
    this.adminQueue = next.catch(() => {});
    return next;
  }

  async gateway(
    method: string,
    path: string,
    gatewayKey: string,
    body?: unknown,
  ): Promise<HttpResponseData> {
    this.registerSecret(gatewayKey);
    return this.transport.request(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${gatewayKey}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async publicGet(path: string): Promise<HttpResponseData> {
    return this.transport.request(`${this.baseUrl}${path}`, { method: 'GET' });
  }

  redact(text: string): string {
    return redactSecrets(text, this.secretMaskList);
  }
}

export async function waitForBackgroundWritesSettled(
  d1: D1Executor,
  options: {
    requestId: string;
    expectUsageEvent?: boolean;
    expectReservationReconciled?: boolean;
    maxWaitMs?: number;
    pollIntervalMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<{ gatewayRequestFound: boolean; usageEventsCount: number; reservationReconciled: boolean }> {
  const cleanReqId = assertSafeId(options.requestId, 'request_id');
  const maxWaitMs = Math.max(100, options.maxWaitMs ?? 15_000);
  const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 250);
  const sleeper = options.sleepFn ?? sleep;
  const expectUsage = options.expectUsageEvent ?? true;
  const expectRsv = options.expectReservationReconciled ?? false;
  const deadline = Date.now() + maxWaitMs;

  let gwFound = false;
  let usageCount = 0;
  let rsvReconciled = !expectRsv;

  while (true) {
    const gwRows = await d1.query<{ id: string }>(
      `SELECT id FROM gateway_requests WHERE id = ${sqlLit(cleanReqId)};`,
    );
    gwFound = gwRows.length > 0;

    if (expectUsage) {
      const ueRows = await d1.query<{ id: string }>(
        `SELECT id FROM usage_events WHERE request_id = ${sqlLit(cleanReqId)};`,
      );
      usageCount = ueRows.length;
    }

    if (expectRsv) {
      const rsvRows = await d1.query<{ is_streaming: number; status: string }>(
        `SELECT is_streaming, status FROM d1_write_reservations WHERE request_id = ${sqlLit(cleanReqId)};`,
      );
      rsvReconciled =
        Number(rsvRows[0]?.is_streaming ?? 0) === 1 && rsvRows[0]?.status === 'reconciled';
    }

    if (gwFound && (!expectUsage || usageCount > 0) && rsvReconciled) {
      return {
        gatewayRequestFound: gwFound,
        usageEventsCount: usageCount,
        reservationReconciled: rsvReconciled,
      };
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `BACKGROUND_WRITE_TIMEOUT: Worker ctx.waitUntil writes for request_id="${cleanReqId}" did not complete within ${maxWaitMs}ms (gateway_request=${gwFound}, usage_events=${usageCount}, reservation_reconciled=${rsvReconciled}).`,
      );
    }

    await sleeper(pollIntervalMs);
  }
}

export async function deleteRowsByExactIds(
  d1: D1Executor,
  table: string,
  column: string,
  ids: Iterable<string>,
): Promise<number> {
  if (!ALLOWED_DELETE_TABLES.has(table)) {
    throw new Error(`Refusing deletion against non-allowlisted table "${table}".`);
  }
  const uniqueIds = Array.from(new Set(ids)).map((id) => assertSafeId(id, `${table}.${column}`));
  if (uniqueIds.length === 0) return 0;

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50);
    const inList = chunk.map((id) => sqlLit(id)).join(',');
    await d1.execute(`DELETE FROM ${table} WHERE ${column} IN (${inList});`);
  }
  return uniqueIds.length;
}

export async function snapshotAdminRateLimitWindows(
  d1: D1Executor,
): Promise<Map<number, RateLimitWindowSnapshot>> {
  const rlRows = await d1.query<Record<string, unknown>>(
    `SELECT scope, window_start, expires_at, count, updated_at
     FROM rate_limit_windows WHERE scope = 'admin:global';`,
  );
  const out = new Map<number, RateLimitWindowSnapshot>();
  for (const r of rlRows) {
    const ws = Number(r.window_start);
    if (Number.isSafeInteger(ws)) {
      out.set(ws, {
        scope: String(r.scope),
        window_start: ws,
        expires_at: Number(r.expires_at ?? 0),
        count: Number(r.count ?? 0),
        updated_at: Number(r.updated_at ?? 0),
      });
    }
  }
  return out;
}

export async function restoreAdminRateLimitWindows(
  d1: D1Executor,
  baseline: ReadonlyMap<number, RateLimitWindowSnapshot>,
  startedMs: number,
): Promise<void> {
  const startMinuteMs = Math.floor(Math.max(0, startedMs - 60_000) / 60_000) * 60_000;
  const rows = await d1.query<{ window_start: number }>(
    `SELECT window_start FROM rate_limit_windows
     WHERE scope = 'admin:global' AND window_start >= ${startMinuteMs};`,
  );
  for (const row of rows) {
    const ws = Number(row.window_start);
    if (!Number.isSafeInteger(ws)) continue;
    const baseWin = baseline.get(ws);
    if (baseWin) {
      await d1.execute(
        `UPDATE rate_limit_windows SET
           expires_at = ${sqlLit(baseWin.expires_at)},
           count = ${sqlLit(baseWin.count)},
           updated_at = ${sqlLit(baseWin.updated_at)}
         WHERE scope = 'admin:global' AND window_start = ${sqlLit(ws)};`,
      );
    } else {
      await d1.execute(
        `DELETE FROM rate_limit_windows WHERE scope = 'admin:global' AND window_start = ${sqlLit(ws)};`,
      );
    }
  }
}

export interface JobBSmokeOptions {
  baseUrl: string;
  adminToken: string;
  d1: D1Executor;
  transport?: HttpTransport;
  maxHealthAttempts?: number;
  maxSessionAttempts?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface JobBSmokeResult {
  healthAttempts: number;
  sessionAttempts: number;
  environment: string;
  authenticated: boolean;
  rateLimitCleaned: boolean;
}

/**
 * Verifies post-deploy Worker readiness via zero-write GET /health polling
 * before running an authenticated GET /admin/v1/session check, while
 * deterministically restoring/deleting only Job B's admin:global
 * rate_limit_windows entries in finally.
 */
export async function runJobBPostDeploySmokeCheck(
  options: JobBSmokeOptions,
): Promise<JobBSmokeResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const transport = options.transport ?? createFetchHttpTransport();
  const maxHealthAttempts = Math.max(1, options.maxHealthAttempts ?? 5);
  const maxSessionAttempts = Math.max(1, options.maxSessionAttempts ?? 3);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 3000);
  const requestTimeoutMs = Math.max(0, options.requestTimeoutMs ?? 15_000);
  const sleeper = options.sleepFn ?? sleep;
  const nowFn = options.now ?? (() => Date.now());
  const maskList = [options.adminToken];

  const buildSignal = (): AbortSignal | undefined =>
    requestTimeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(requestTimeoutMs)
      : undefined;

  await options.d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);

  let healthAttempts = 0;
  let healthOk = false;
  let lastHealthError = 'no_attempt';
  for (let attempt = 1; attempt <= maxHealthAttempts; attempt += 1) {
    healthAttempts = attempt;
    try {
      const sig = buildSignal();
      const res = await transport.request(`${baseUrl}/health`, {
        method: 'GET',
        ...(sig ? { signal: sig } : {}),
      });
      if (res.status === 200 && res.json?.status === 'ok') {
        healthOk = true;
        break;
      }
      lastHealthError = `HTTP ${res.status}`;
    } catch (err) {
      lastHealthError = redactSecrets(err instanceof Error ? err.message : String(err), maskList);
    }
    if (attempt < maxHealthAttempts) {
      await sleeper(pollIntervalMs);
    }
  }
  if (!healthOk) {
    throw new Error(
      redactSecrets(
        `JOB_B_HEALTH_SMOKE_FAILED: ${baseUrl}/health did not return 200 ok across ${healthAttempts} attempt(s): ${lastHealthError}`,
        maskList,
      ),
    );
  }

  const startedMs = nowFn();
  const baselineWindows = await snapshotAdminRateLimitWindows(options.d1);
  let sessionAttempts = 0;
  let environment = '';
  let authenticated = false;

  try {
    let lastSessionError = 'no_attempt';
    for (let attempt = 1; attempt <= maxSessionAttempts; attempt += 1) {
      sessionAttempts = attempt;
      try {
        const sig = buildSignal();
        const res = await transport.request(`${baseUrl}/admin/v1/session`, {
          method: 'GET',
          headers: { authorization: `Bearer ${options.adminToken}` },
          ...(sig ? { signal: sig } : {}),
        });
        const data = (res.json?.data ?? null) as Record<string, unknown> | null;
        if (
          res.status === 200 &&
          data?.authenticated === true &&
          typeof data?.environment === 'string' &&
          data.environment === 'staging'
        ) {
          authenticated = true;
          environment = data.environment;
          break;
        }
        lastSessionError = `HTTP ${res.status} (env=${String(data?.environment ?? 'unknown')})`;
        if (res.status !== 401 && res.status !== 503 && res.status !== 429) {
          break;
        }
      } catch (err) {
        lastSessionError = redactSecrets(err instanceof Error ? err.message : String(err), maskList);
      }
      if (attempt < maxSessionAttempts) {
        await sleeper(pollIntervalMs);
      }
    }
    if (!authenticated) {
      throw new Error(
        redactSecrets(
          `JOB_B_SESSION_SMOKE_FAILED: ${baseUrl}/admin/v1/session verification failed across ${sessionAttempts} attempt(s): ${lastSessionError}`,
          maskList,
        ),
      );
    }
  } finally {
    await restoreAdminRateLimitWindows(options.d1, baselineWindows, startedMs);
  }

  return {
    healthAttempts,
    sessionAttempts,
    environment,
    authenticated,
    rateLimitCleaned: true,
  };
}

export interface SnapshotBudgetRow {
  utc_date: string;
  reserved_writes: number;
  observed_writes: number;
  estimated_writes: number;
  highest_stage_alert: number;
  updated_at: number;
}

export interface SyntheticBudgetSnapshotEntry {
  utcDate: string;
  existedBefore: boolean;
  row: SnapshotBudgetRow | null;
}

export interface RateLimitWindowSnapshot {
  scope: string;
  window_start: number;
  expires_at: number;
  count: number;
  updated_at: number;
}

export interface KvBaselineEntry {
  key: string;
  existedBefore: boolean;
  value?: string | null;
  valueSha256?: string | null;
  metadata?: Record<string, unknown> | null;
  expiration?: number | null;
  fingerprint?: string | null;
  mutatedByTest?: boolean;
  invalidatedByTest?: boolean;
  testWrittenSha256?: string | null;
  testWrittenMetadata?: Record<string, unknown> | null;
  testWrittenExpiration?: number | null;
  testWrittenFingerprint?: string | null;
  testWriteInFlight?: boolean;
}

export interface StagingRunManifest {
  version: 1;
  runId: string;
  jobName: string;
  startedMs: number;
  providerIds: string[];
  credentialIds: string[];
  groupIds: string[];
  modelIds: string[];
  keyIds: string[];
  requestIds: string[];
  usageEventIds: string[];
  quotaSnapshotIds?: string[];
  alertIds: string[];
  auditIds: string[];
  hostingMetricIds: string[];
  reservationIds: string[];
  usageDailyKeys: Array<{ date: string; providerId: string; credentialId: string }>;
  syntheticBudgetSnapshots: SyntheticBudgetSnapshotEntry[];
  todayBudgetDate: string | null;
  todayBudgetSnapshot: SnapshotBudgetRow | null;
  shouldRestoreTodayBudget: boolean;
  baselineExternalRequestIds: string[];
  baselineExternalReservationIds: string[];
  baselineExternalAuditIds?: string[];
  baselineExternalAlertIds?: string[];
  baselineExternalHostingMetricIds?: string[];
  baselineAdminRateLimitWindows?: RateLimitWindowSnapshot[];
  baselineKvSnapshots?: KvBaselineEntry[];
  trackedKvKeys?: string[];
  mutatedSettings?: boolean;
  mutatedRouting?: boolean;
  hostingRefreshTriggered?: boolean;
  hostingRefreshInFlight?: boolean;
  hostingRefreshBeforeIds?: string[];
  hasBaselineExternalSnapshot?: boolean;
  expectedTodayObservedAtRestore: number | null;
  settingsBaseline: Record<string, unknown> | null;
  routingBaseline: SnapshotRoutingPolicy | null;
}

export interface IncompleteRunRecord {
  auditId: string;
  runId: string;
  jobName: string;
  createdAt: number;
  manifest: StagingRunManifest;
}

export interface RecoveryEvidenceBundle {
  runId: string;
  auditId: string;
  detectedAt: number;
  manifest: StagingRunManifest;
  liveRows: {
    providers: Array<Record<string, unknown>>;
    credentials: Array<Record<string, unknown>>;
    fallbackGroups: Array<Record<string, unknown>>;
    models: Array<Record<string, unknown>>;
    gatewayClients: Array<Record<string, unknown>>;
    gatewayRequests: Array<Record<string, unknown>>;
    quotaSnapshots?: Array<Record<string, unknown>>;
    alertEvents?: Array<Record<string, unknown>>;
    hostingMetrics?: Array<Record<string, unknown>>;
    auditEvents?: Array<Record<string, unknown>>;
    reservations: Array<Record<string, unknown>>;
    budgetDaily: Array<Record<string, unknown>>;
    settings: Array<Record<string, unknown>>;
  };
}

export function assertHistoricalBudgetDate(utcDate: string): string {
  const clean = assertSafeUtcDate(utcDate);
  if (clean >= '2020-01-01') {
    throw new Error(`Synthetic budget date must be strictly historical (< 2020-01-01), got "${clean}".`);
  }
  return clean;
}

export interface SnapshotRoutingPolicy {
  selection_strategy: string;
  free_only: boolean;
  auto_routing_enabled: boolean;
  max_total_attempts: number;
  max_per_provider_attempts: number;
  request_timeout_ms: number;
  cooldown_seconds: number;
  circuit_failure_threshold: number;
  circuit_window_seconds: number;
  circuit_cooldown_seconds: number;
}

export class CleanupTracker {
  readonly runId: string;
  readonly jobName: string;
  readonly modelIds = new Set<string>();
  readonly credentialIds = new Set<string>();
  readonly groupIds = new Set<string>();
  readonly providerIds = new Set<string>();
  readonly keyIds = new Set<string>();
  readonly requestIds = new Set<string>();
  readonly usageEventIds = new Set<string>();
  readonly quotaSnapshotIds = new Set<string>();
  readonly alertIds = new Set<string>();
  readonly auditIds = new Set<string>();
  readonly hostingMetricIds = new Set<string>();
  readonly reservationIds = new Set<string>();
  readonly usageDailyKeys: Array<{ date: string; providerId: string; credentialId: string }> = [];
  readonly syntheticBudgetSnapshots = new Map<string, SyntheticBudgetSnapshotEntry>();
  readonly trackedKvKeys = new Set<string>();

  private settingsBaseline: Record<string, unknown> | null = null;
  private routingBaseline: SnapshotRoutingPolicy | null = null;
  private todayBudgetDate: string | null = null;
  private todayBudgetSnapshot: SnapshotBudgetRow | null = null;
  private shouldRestoreTodayBudget = false;
  private readonly baselineExternalRequestIds = new Set<string>();
  private readonly baselineExternalReservationIds = new Set<string>();
  private readonly baselineExternalAuditIds = new Set<string>();
  private readonly baselineExternalAlertIds = new Set<string>();
  private readonly baselineExternalHostingMetricIds = new Set<string>();
  private readonly baselineAdminRateLimitWindows = new Map<number, RateLimitWindowSnapshot>();
  private readonly baselineKvSnapshots = new Map<string, KvBaselineEntry>();
  private mutatedSettings = false;
  private mutatedRouting = false;
  private hostingRefreshTriggered = false;
  private hostingRefreshInFlight = false;
  private readonly hostingRefreshBeforeIds = new Set<string>();
  private hasBaselineExternalSnapshot = false;
  private expectedTodayObservedAtRestore: number | null = null;
  private journalWritten = false;
  private testStartedMs = Date.now();
  private readonly kvAdapter?: KvCleanupAdapter;
  private readonly nowFn: () => number;
  private readonly kvPreflightOptions: KvExpirationPreflightOptions;

  constructor(
    private readonly client: PacedAdminClient,
    private readonly d1: D1Executor,
    options?: {
      runId?: string;
      jobName?: string;
      kv?: KvCleanupAdapter;
      now?: () => number;
      kvPreflight?: KvExpirationPreflightOptions;
    },
  ) {
    this.runId = options?.runId ? assertSafeId(options.runId, 'runId') : newProbeId('p1brun');
    this.jobName = options?.jobName ?? 'staging_verify';
    this.kvAdapter = options?.kv;
    this.nowFn = options?.now ?? (() => Date.now());
    this.kvPreflightOptions = options?.kvPreflight ? { ...options.kvPreflight } : {};
    this.testStartedMs = this.nowFn();
  }

  markStart(): void {
    this.testStartedMs = Date.now();
  }

  markSettingsMutated(): void {
    this.mutatedSettings = true;
  }

  markRoutingMutated(): void {
    this.mutatedRouting = true;
  }

  markHostingRefreshTriggered(): void {
    this.hostingRefreshTriggered = true;
  }

  markHostingRefreshInFlight(beforeIds: Iterable<string>): void {
    this.hostingRefreshTriggered = true;
    this.hostingRefreshInFlight = true;
    this.hostingRefreshBeforeIds.clear();
    for (const id of beforeIds) {
      this.hostingRefreshBeforeIds.add(assertSafeId(id, 'hosting_metrics.id'));
    }
  }

  clearHostingRefreshInFlight(): void {
    this.hostingRefreshInFlight = false;
  }

  trackKvKey(key: string): void {
    if (key.trim()) {
      this.trackedKvKeys.add(key);
    }
  }

  markKvMutatedInTest(key: string, action: 'invalidated' | 'write_in_flight'): void {
    if (!key.trim()) return;
    this.trackedKvKeys.add(key);
    const existing = this.baselineKvSnapshots.get(key) ?? {
      key,
      existedBefore: false,
      value: null,
      valueSha256: null,
      metadata: null,
      expiration: null,
      fingerprint: null,
      invalidatedByTest: false,
      testWrittenSha256: null,
      testWrittenMetadata: null,
      testWrittenExpiration: null,
      testWrittenFingerprint: null,
    };
    existing.mutatedByTest = true;
    if (action === 'invalidated') {
      existing.invalidatedByTest = true;
    } else if (action === 'write_in_flight') {
      existing.testWriteInFlight = true;
      existing.invalidatedByTest = existing.invalidatedByTest ?? false;
    }
    this.baselineKvSnapshots.set(key, existing);
  }

  async recordPostMutationKvSnapshot(key: string): Promise<void> {
    if (!this.kvAdapter) {
      throw new Error(`KV_ADAPTER_REQUIRED: Cannot inspect post-mutation KV state for "${key}" without KvCleanupAdapter.`);
    }
    const existing = this.baselineKvSnapshots.get(key);
    if (!existing) {
      throw new Error(`KV_BASELINE_MISSING: Cannot record post-mutation state for "${key}" without baseline snapshot.`);
    }
    if (key.trim()) {
      this.trackedKvKeys.add(key);
    }
    const snap = await this.kvAdapter.getSnapshot(key);
    existing.testWriteInFlight = false;
    existing.mutatedByTest = true;

    const baseFingerprint =
      existing.fingerprint ??
      (await computeKvSnapshotFingerprint({
        exists: existing.existedBefore,
        valueSha256: existing.valueSha256 ?? null,
        metadata: existing.metadata ?? null,
        expiration: existing.expiration ?? null,
      }));
    existing.fingerprint = baseFingerprint;

    if (snap.exists && snap.valueSha256) {
      const snapMetadata = normalizeKvMetadata(snap.metadata ?? null);
      const snapExpiration = normalizeKvExpiration(snap.expiration ?? null);
      const snapFingerprint = await computeKvSnapshotFingerprint({
        exists: true,
        valueSha256: snap.valueSha256,
        metadata: snapMetadata,
        expiration: snapExpiration,
      });
      // Record test ownership when key did not exist before OR any snapshot dimension
      // (value SHA-256, metadata, expiration) changed from the pre-test baseline.
      if (!existing.existedBefore || snapFingerprint !== baseFingerprint) {
        existing.testWrittenSha256 = snap.valueSha256;
        existing.testWrittenMetadata = snapMetadata;
        existing.testWrittenExpiration = snapExpiration;
        existing.testWrittenFingerprint = snapFingerprint;
      } else {
        existing.testWrittenSha256 = null;
        existing.testWrittenMetadata = null;
        existing.testWrittenExpiration = null;
        existing.testWrittenFingerprint = null;
      }
      existing.invalidatedByTest = false;
    } else {
      existing.testWrittenSha256 = null;
      existing.testWrittenMetadata = null;
      existing.testWrittenExpiration = null;
      existing.testWrittenFingerprint = null;
      existing.invalidatedByTest = true;
    }
    this.baselineKvSnapshots.set(key, existing);
  }

  async snapshotBaselineExternalState(
    kvKeysToInspect: string[] = ['models:public:v1'],
    options?: { kvPreflight?: KvExpirationPreflightOptions },
  ): Promise<void> {
    this.testStartedMs = this.nowFn();

    const extAudits = await this.d1.query<{ id: string }>(
      `SELECT id FROM audit_events
       WHERE resource_id IS NULL
          OR resource_id = 'default'
          OR resource_type IN ('settings', 'routing_policy', 'hosting_metrics');`,
    );
    this.baselineExternalAuditIds.clear();
    for (const r of extAudits) this.baselineExternalAuditIds.add(String(r.id));

    const extAlerts = await this.d1.query<{ id: string }>(
      `SELECT id FROM alert_events WHERE resource_id IS NULL OR resource_id = 'relaynest-db';`,
    );
    this.baselineExternalAlertIds.clear();
    for (const r of extAlerts) this.baselineExternalAlertIds.add(String(r.id));

    const extMetrics = await this.d1.query<{ id: string }>(`SELECT id FROM hosting_metrics;`);
    this.baselineExternalHostingMetricIds.clear();
    for (const r of extMetrics) this.baselineExternalHostingMetricIds.add(String(r.id));

    const baselineWindows = await snapshotAdminRateLimitWindows(this.d1);
    this.baselineAdminRateLimitWindows.clear();
    for (const [ws, entry] of baselineWindows.entries()) {
      this.baselineAdminRateLimitWindows.set(ws, entry);
    }

    if (kvKeysToInspect.length > 0 && !this.kvAdapter) {
      throw new Error(
        `KV_ADAPTER_REQUIRED: Cannot snapshot pre-test KV value(s) (${kvKeysToInspect.join(', ')}) without KvCleanupAdapter.`,
      );
    }
    const mergedPreflight: KvExpirationPreflightOptions = {
      ...this.kvPreflightOptions,
      ...options?.kvPreflight,
      nowMs: options?.kvPreflight?.nowMs ?? this.kvPreflightOptions.nowMs ?? this.nowFn(),
    };
    const stagedBaselines: KvBaselineEntry[] = [];
    for (const kvKey of kvKeysToInspect) {
      const snap = await this.kvAdapter!.getSnapshot(kvKey);
      if (snap.exists && snap.value !== null && this.client.redact(snap.value) !== snap.value) {
        throw new Error(
          `KV_SECRET_SNAPSHOT_REFUSED: KV key "${kvKey}" matched secret redaction pattern; refusing to persist secret into audit journal.`,
        );
      }
      const metadata = snap.exists ? normalizeKvMetadata(snap.metadata ?? null) : null;
      const expiration = snap.exists ? normalizeKvExpiration(snap.expiration ?? null) : null;

      // Read-only expiration lifetime preflight: NEVER extend or modify existing TTL.
      const ttlDecision = evaluateKvExpirationPreflight({
        key: kvKey,
        exists: snap.exists,
        expiration,
        ...mergedPreflight,
      });
      if (!ttlDecision.sufficient) {
        throw new Error(
          `KV_EXPIRATION_PREFLIGHT_FAILED: Pre-existing KV key "${kvKey}" failed TTL preflight (${ttlDecision.reason}; expiration=${String(ttlDecision.expiration)}, nowSec=${ttlDecision.nowSec}, remaining=${String(ttlDecision.remainingSeconds)}s, minRequired=${ttlDecision.minRequiredSeconds}s, cfMinWindow=${ttlDecision.cloudflareMinWindowSeconds}s); aborting before any staging mutation without altering TTL.`,
        );
      }

      const fingerprint = await computeKvSnapshotFingerprint({
        exists: snap.exists,
        valueSha256: snap.valueSha256,
        metadata,
        expiration,
      });
      stagedBaselines.push({
        key: kvKey,
        existedBefore: snap.exists,
        value: snap.value,
        valueSha256: snap.valueSha256,
        metadata,
        expiration,
        fingerprint,
        mutatedByTest: false,
        invalidatedByTest: false,
        testWrittenSha256: null,
        testWrittenMetadata: null,
        testWrittenExpiration: null,
        testWrittenFingerprint: null,
        testWriteInFlight: false,
      });
    }
    for (const entry of stagedBaselines) {
      this.baselineKvSnapshots.set(entry.key, entry);
    }
    this.hasBaselineExternalSnapshot = true;
  }

  trackSettingsSnapshot(settings: Record<string, unknown>): void {
    this.settingsBaseline = structuredClone(settings);
  }

  trackRoutingSnapshot(policy: SnapshotRoutingPolicy): void {
    this.routingBaseline = {
      selection_strategy: policy.selection_strategy,
      free_only: policy.free_only,
      auto_routing_enabled: policy.auto_routing_enabled,
      max_total_attempts: policy.max_total_attempts,
      max_per_provider_attempts: policy.max_per_provider_attempts,
      request_timeout_ms: policy.request_timeout_ms,
      cooldown_seconds: policy.cooldown_seconds,
      circuit_failure_threshold: policy.circuit_failure_threshold,
      circuit_window_seconds: policy.circuit_window_seconds,
      circuit_cooldown_seconds: policy.circuit_cooldown_seconds,
    };
  }

  async snapshotTodayBudget(utcDate: string): Promise<void> {
    this.todayBudgetDate = assertSafeUtcDate(utcDate);
    this.shouldRestoreTodayBudget = true;
    const rows = await this.d1.query<Record<string, unknown>>(
      `SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at
       FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(this.todayBudgetDate)};`,
    );
    const row = rows[0];
    this.todayBudgetSnapshot = row
      ? {
          utc_date: String(row.utc_date),
          reserved_writes: Number(row.reserved_writes ?? 0),
          observed_writes: Number(row.observed_writes ?? 0),
          estimated_writes: Number(row.estimated_writes ?? 0),
          highest_stage_alert: Number(row.highest_stage_alert ?? 0),
          updated_at: Number(row.updated_at ?? 0),
        }
      : null;

    const extReqs = await this.d1.query<{ id: string }>(`SELECT id FROM gateway_requests;`);
    this.baselineExternalRequestIds.clear();
    for (const r of extReqs) this.baselineExternalRequestIds.add(String(r.id));

    const extRsvs = await this.d1.query<{ id: string }>(
      `SELECT id FROM d1_write_reservations WHERE utc_date = ${sqlLit(this.todayBudgetDate)};`,
    );
    this.baselineExternalReservationIds.clear();
    for (const r of extRsvs) this.baselineExternalReservationIds.add(String(r.id));
  }

  setExpectedTodayObservedAtRestore(observedWrites: number): void {
    this.expectedTodayObservedAtRestore = observedWrites;
  }

  async detectConcurrentTodayActivity(): Promise<{ concurrent: boolean; reason?: string }> {
    if (!this.todayBudgetDate) return { concurrent: false };
    await this.discoverGeneratedRecords();

    const reqRows = await this.d1.query<{ id: string }>(`SELECT id FROM gateway_requests;`);
    const unexpectedReqs = reqRows
      .map((r) => String(r.id))
      .filter((id) => !this.baselineExternalRequestIds.has(id) && !this.requestIds.has(id));
    if (unexpectedReqs.length > 0) {
      return {
        concurrent: true,
        reason: `Untracked concurrent gateway_requests row(s) detected: ${unexpectedReqs.join(', ')}`,
      };
    }

    const rsvRows = await this.d1.query<{ id: string }>(
      `SELECT id FROM d1_write_reservations WHERE utc_date = ${sqlLit(this.todayBudgetDate)};`,
    );
    const unexpectedRsvs = rsvRows
      .map((r) => String(r.id))
      .filter((id) => !this.baselineExternalReservationIds.has(id) && !this.reservationIds.has(id));
    if (unexpectedRsvs.length > 0) {
      return {
        concurrent: true,
        reason: `Untracked concurrent d1_write_reservations row(s) on ${this.todayBudgetDate}: ${unexpectedRsvs.join(', ')}`,
      };
    }

    if (this.expectedTodayObservedAtRestore !== null) {
      const budgetRows = await this.d1.query<{ observed_writes: number }>(
        `SELECT observed_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(this.todayBudgetDate)};`,
      );
      const currentObserved = Number(budgetRows[0]?.observed_writes ?? -1);
      if (currentObserved !== this.expectedTodayObservedAtRestore) {
        return {
          concurrent: true,
          reason: `Today budget observed_writes drifted concurrently (${currentObserved} != expected ${this.expectedTodayObservedAtRestore}).`,
        };
      }
    }

    return { concurrent: false };
  }

  trackUsageDailyKey(date: string, providerId: string, credentialId: string): void {
    this.usageDailyKeys.push({
      date: assertSafeUtcDate(date),
      providerId: assertSafeId(providerId, 'usage_daily.provider_id'),
      credentialId: assertSafeId(credentialId, 'usage_daily.credential_id'),
    });
  }

  async snapshotSyntheticBudgetDate(utcDate: string): Promise<SyntheticBudgetSnapshotEntry> {
    const clean = assertHistoricalBudgetDate(utcDate);
    const existing = this.syntheticBudgetSnapshots.get(clean);
    if (existing) return existing;

    const rows = await this.d1.query<Record<string, unknown>>(
      `SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at
       FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(clean)};`,
    );
    const row = rows[0];
    const entry: SyntheticBudgetSnapshotEntry = {
      utcDate: clean,
      existedBefore: Boolean(row),
      row: row
        ? {
            utc_date: String(row.utc_date),
            reserved_writes: Number(row.reserved_writes ?? 0),
            observed_writes: Number(row.observed_writes ?? 0),
            estimated_writes: Number(row.estimated_writes ?? 0),
            highest_stage_alert: Number(row.highest_stage_alert ?? 0),
            updated_at: Number(row.updated_at ?? 0),
          }
        : null,
    };
    this.syntheticBudgetSnapshots.set(clean, entry);
    return entry;
  }

  toManifest(): StagingRunManifest {
    return {
      version: 1,
      runId: this.runId,
      jobName: this.jobName,
      startedMs: this.testStartedMs,
      providerIds: Array.from(this.providerIds),
      credentialIds: Array.from(this.credentialIds),
      groupIds: Array.from(this.groupIds),
      modelIds: Array.from(this.modelIds),
      keyIds: Array.from(this.keyIds),
      requestIds: Array.from(this.requestIds),
      usageEventIds: Array.from(this.usageEventIds),
      quotaSnapshotIds: Array.from(this.quotaSnapshotIds),
      alertIds: Array.from(this.alertIds),
      auditIds: Array.from(this.auditIds),
      hostingMetricIds: Array.from(this.hostingMetricIds),
      reservationIds: Array.from(this.reservationIds),
      usageDailyKeys: structuredClone(this.usageDailyKeys),
      syntheticBudgetSnapshots: Array.from(this.syntheticBudgetSnapshots.values()),
      todayBudgetDate: this.todayBudgetDate,
      todayBudgetSnapshot: structuredClone(this.todayBudgetSnapshot),
      shouldRestoreTodayBudget: this.shouldRestoreTodayBudget,
      baselineExternalRequestIds: Array.from(this.baselineExternalRequestIds),
      baselineExternalReservationIds: Array.from(this.baselineExternalReservationIds),
      baselineExternalAuditIds: Array.from(this.baselineExternalAuditIds),
      baselineExternalAlertIds: Array.from(this.baselineExternalAlertIds),
      baselineExternalHostingMetricIds: Array.from(this.baselineExternalHostingMetricIds),
      baselineAdminRateLimitWindows: Array.from(this.baselineAdminRateLimitWindows.values()),
      baselineKvSnapshots: Array.from(this.baselineKvSnapshots.values()).map((entry) => structuredClone(entry)),
      trackedKvKeys: Array.from(this.trackedKvKeys),
      mutatedSettings: this.mutatedSettings,
      mutatedRouting: this.mutatedRouting,
      hostingRefreshTriggered: this.hostingRefreshTriggered,
      hostingRefreshInFlight: this.hostingRefreshInFlight,
      hostingRefreshBeforeIds: Array.from(this.hostingRefreshBeforeIds),
      hasBaselineExternalSnapshot: this.hasBaselineExternalSnapshot,
      expectedTodayObservedAtRestore: this.expectedTodayObservedAtRestore,
      settingsBaseline: structuredClone(this.settingsBaseline),
      routingBaseline: structuredClone(this.routingBaseline),
    };
  }

  static fromManifest(
    client: PacedAdminClient,
    d1: D1Executor,
    manifest: StagingRunManifest,
    options?: { kv?: KvCleanupAdapter; now?: () => number },
  ): CleanupTracker {
    const tracker = new CleanupTracker(client, d1, {
      runId: manifest.runId,
      jobName: manifest.jobName,
      kv: options?.kv,
      now: options?.now,
    });
    tracker.testStartedMs = manifest.startedMs;
    for (const id of manifest.providerIds) tracker.providerIds.add(assertSafeId(id));
    for (const id of manifest.credentialIds) tracker.credentialIds.add(assertSafeId(id));
    for (const id of manifest.groupIds) tracker.groupIds.add(assertSafeId(id));
    for (const id of manifest.modelIds) tracker.modelIds.add(assertSafeId(id));
    for (const id of manifest.keyIds) tracker.keyIds.add(assertSafeId(id));
    for (const id of manifest.requestIds) tracker.requestIds.add(assertSafeId(id));
    for (const id of manifest.usageEventIds) tracker.usageEventIds.add(assertSafeId(id));
    for (const id of manifest.quotaSnapshotIds ?? []) tracker.quotaSnapshotIds.add(assertSafeId(id));
    for (const id of manifest.alertIds) tracker.alertIds.add(assertSafeId(id));
    for (const id of manifest.auditIds) tracker.auditIds.add(assertSafeId(id));
    for (const id of manifest.hostingMetricIds) tracker.hostingMetricIds.add(assertSafeId(id));
    for (const id of manifest.reservationIds) tracker.reservationIds.add(assertSafeId(id));
    for (const k of manifest.usageDailyKeys) {
      tracker.trackUsageDailyKey(k.date, k.providerId, k.credentialId);
    }
    for (const snap of manifest.syntheticBudgetSnapshots) {
      assertHistoricalBudgetDate(snap.utcDate);
      tracker.syntheticBudgetSnapshots.set(snap.utcDate, structuredClone(snap));
    }
    tracker.todayBudgetDate = manifest.todayBudgetDate;
    tracker.todayBudgetSnapshot = structuredClone(manifest.todayBudgetSnapshot);
    tracker.shouldRestoreTodayBudget = manifest.shouldRestoreTodayBudget;
    for (const id of manifest.baselineExternalRequestIds) {
      tracker.baselineExternalRequestIds.add(assertSafeId(id));
    }
    for (const id of manifest.baselineExternalReservationIds) {
      tracker.baselineExternalReservationIds.add(assertSafeId(id));
    }
    for (const id of manifest.baselineExternalAuditIds ?? []) {
      tracker.baselineExternalAuditIds.add(assertSafeId(id));
    }
    for (const id of manifest.baselineExternalAlertIds ?? []) {
      tracker.baselineExternalAlertIds.add(assertSafeId(id));
    }
    for (const id of manifest.baselineExternalHostingMetricIds ?? []) {
      tracker.baselineExternalHostingMetricIds.add(assertSafeId(id));
    }
    for (const w of manifest.baselineAdminRateLimitWindows ?? []) {
      tracker.baselineAdminRateLimitWindows.set(w.window_start, structuredClone(w));
    }
    for (const kvSnap of manifest.baselineKvSnapshots ?? []) {
      tracker.baselineKvSnapshots.set(kvSnap.key, structuredClone(kvSnap));
    }
    for (const kvKey of manifest.trackedKvKeys ?? []) {
      tracker.trackedKvKeys.add(kvKey);
    }
    tracker.mutatedSettings = Boolean(manifest.mutatedSettings);
    tracker.mutatedRouting = Boolean(manifest.mutatedRouting);
    tracker.hostingRefreshTriggered = Boolean(manifest.hostingRefreshTriggered);
    tracker.hostingRefreshInFlight = Boolean(manifest.hostingRefreshInFlight);
    for (const id of manifest.hostingRefreshBeforeIds ?? []) {
      tracker.hostingRefreshBeforeIds.add(assertSafeId(id, 'hosting_metrics.id'));
    }
    tracker.hasBaselineExternalSnapshot = Boolean(manifest.hasBaselineExternalSnapshot);
    tracker.expectedTodayObservedAtRestore = manifest.expectedTodayObservedAtRestore;
    tracker.settingsBaseline = structuredClone(manifest.settingsBaseline);
    tracker.routingBaseline = structuredClone(manifest.routingBaseline);
    return tracker;
  }

  async flushJournal(
    action: 'staging.verify.in_progress' | 'staging.verify.recovered' = 'staging.verify.in_progress',
  ): Promise<void> {
    const journalId = `aud_${this.runId}`;
    const safeJson = this.client.redact(JSON.stringify(this.toManifest()));
    const now = Date.now();
    await this.d1.execute(`
      INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
      VALUES (${sqlLit(journalId)}, 'staging_harness', ${sqlLit(action)}, 'staging_verify_run', ${sqlLit(this.runId)}, ${sqlLit(safeJson)}, ${now})
      ON CONFLICT(id) DO UPDATE SET
        action = excluded.action,
        safe_metadata_json = excluded.safe_metadata_json,
        created_at = excluded.created_at;
    `);
    this.journalWritten = true;
  }

  async discoverGeneratedRecords(options?: {
    providerIds?: Iterable<string>;
    credentialIds?: Iterable<string>;
    clientIds?: Iterable<string>;
    requestIds?: Iterable<string>;
  }): Promise<void> {
    const provIds = Array.from(options?.providerIds ?? this.providerIds).map((id) =>
      assertSafeId(id, 'provider_id'),
    );
    const credIds = Array.from(options?.credentialIds ?? this.credentialIds).map((id) =>
      assertSafeId(id, 'credential_id'),
    );
    const cliIds = Array.from(options?.clientIds ?? this.keyIds).map((id) =>
      assertSafeId(id, 'client_id'),
    );
    const reqIds = Array.from(options?.requestIds ?? this.requestIds).map((id) =>
      assertSafeId(id, 'request_id'),
    );

    const ownedResourceIds = [
      ...provIds,
      ...credIds,
      ...this.groupIds,
      ...this.modelIds,
      ...cliIds,
    ];

    if (ownedResourceIds.length > 0) {
      const resIn = ownedResourceIds.map((id) => sqlLit(id)).join(',');
      const auditRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM audit_events WHERE resource_id IN (${resIn}) AND created_at >= ${this.testStartedMs - 60_000};`,
      );
      for (const r of auditRows) this.auditIds.add(String(r.id));

      const alertRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM alert_events WHERE resource_id IN (${resIn}) AND created_at >= ${this.testStartedMs - 60_000};`,
      );
      for (const r of alertRows) this.alertIds.add(String(r.id));
    }

    if (
      this.hasBaselineExternalSnapshot ||
      this.mutatedSettings ||
      this.mutatedRouting ||
      this.hostingRefreshTriggered ||
      this.groupIds.size > 0 ||
      this.providerIds.size > 0 ||
      this.journalWritten
    ) {
      const journalId = `aud_${this.runId}`;
      const globalAuditRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM audit_events
         WHERE (resource_id IS NULL
                OR resource_id = 'default'
                OR resource_type IN ('settings', 'routing_policy', 'hosting_metrics'))
           AND created_at >= ${this.testStartedMs - 60_000};`,
      );
      for (const r of globalAuditRows) {
        const aid = String(r.id);
        if (aid === journalId || this.baselineExternalAuditIds.has(aid)) continue;
        this.auditIds.add(aid);
      }

      const d1AlertRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM alert_events
         WHERE (resource_id IS NULL OR (resource_type = 'd1' AND resource_id = 'relaynest-db'))
           AND created_at >= ${this.testStartedMs - 60_000};`,
      );
      for (const r of d1AlertRows) {
        const alId = String(r.id);
        if (this.baselineExternalAlertIds.has(alId)) continue;
        this.alertIds.add(alId);
      }
    }

    // NOTE: hosting_metrics ownership is NEVER inferred by observed_at timestamp alone.
    // Only explicit verified row IDs recorded in `this.hostingMetricIds` are cleaned.

    if (provIds.length > 0 || credIds.length > 0) {
      const clauses: string[] = [];
      if (provIds.length > 0) {
        clauses.push(`provider_id IN (${provIds.map((id) => sqlLit(id)).join(',')})`);
      }
      if (credIds.length > 0) {
        clauses.push(`credential_id IN (${credIds.map((id) => sqlLit(id)).join(',')})`);
      }
      const qRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM quota_snapshots WHERE ${clauses.join(' OR ')};`,
      );
      for (const r of qRows) this.quotaSnapshotIds.add(String(r.id));
    }

    if (cliIds.length > 0) {
      const cliIn = cliIds.map((id) => sqlLit(id)).join(',');
      const gwRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM gateway_requests WHERE client_id IN (${cliIn});`,
      );
      for (const r of gwRows) {
        const rid = String(r.id);
        this.requestIds.add(rid);
        reqIds.push(rid);
      }
      const ueRows = await this.d1.query<{
        id: string;
        provider_id: string | null;
        credential_id: string | null;
        created_at: number;
      }>(`SELECT id, provider_id, credential_id, created_at FROM usage_events WHERE client_id IN (${cliIn});`);
      for (const r of ueRows) {
        this.usageEventIds.add(String(r.id));
        if (r.provider_id && r.credential_id) {
          this.trackUsageDailyKey(
            new Date(Number(r.created_at)).toISOString().slice(0, 10),
            String(r.provider_id),
            String(r.credential_id),
          );
        }
      }
    }

    if (reqIds.length > 0) {
      const reqIn = Array.from(new Set(reqIds))
        .map((id) => sqlLit(id))
        .join(',');
      const rsvRows = await this.d1.query<{ id: string }>(
        `SELECT id FROM d1_write_reservations WHERE request_id IN (${reqIn});`,
      );
      for (const r of rsvRows) this.reservationIds.add(String(r.id));
      const ueByReq = await this.d1.query<{
        id: string;
        provider_id: string | null;
        credential_id: string | null;
        created_at: number;
      }>(`SELECT id, provider_id, credential_id, created_at FROM usage_events WHERE request_id IN (${reqIn});`);
      for (const r of ueByReq) {
        this.usageEventIds.add(String(r.id));
        if (r.provider_id && r.credential_id) {
          this.trackUsageDailyKey(
            new Date(Number(r.created_at)).toISOString().slice(0, 10),
            String(r.provider_id),
            String(r.credential_id),
          );
        }
      }
    }
  }

  private async cleanupOwnedRateLimitWindows(): Promise<void> {
    if (this.keyIds.size > 0) {
      const gwScopes: string[] = [];
      for (const kid of this.keyIds) {
        const safeKid = assertSafeId(kid, 'gateway_client.id');
        gwScopes.push(sqlLit(`gw:${safeKid}`), sqlLit(`gw_daily:${safeKid}`));
      }
      for (let i = 0; i < gwScopes.length; i += 50) {
        const chunk = gwScopes.slice(i, i + 50);
        await this.d1.execute(
          `DELETE FROM rate_limit_windows WHERE scope IN (${chunk.join(',')});`,
        );
      }
    }

    if (this.hasBaselineExternalSnapshot) {
      await restoreAdminRateLimitWindows(this.d1, this.baselineAdminRateLimitWindows, this.testStartedMs);
    }
  }

  async cleanupAll(options?: { preserveJournal?: boolean }): Promise<void> {
    const errors: string[] = [];
    const runStep = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        errors.push(`${label}: ${this.client.redact(err instanceof Error ? err.message : String(err))}`);
      }
    };

    await runStep('discover_generated_records', () => this.discoverGeneratedRecords());

    // Delete entities in FK-safe order via exact tracked IDs
    await runStep('delete_models', () => deleteRowsByExactIds(this.d1, 'models', 'id', this.modelIds).then(() => {}));
    await runStep('delete_credentials', () => deleteRowsByExactIds(this.d1, 'credentials', 'id', this.credentialIds).then(() => {}));
    await runStep('delete_groups', async () => {
      for (const gid of this.groupIds) {
        const res = await this.client.admin('DELETE', `/admin/v1/groups/${gid}`);
        if (res.status !== 200 && res.status !== 404) {
          await deleteRowsByExactIds(this.d1, 'fallback_groups', 'id', [gid]);
        }
      }
    });

    // If no KvCleanupAdapter is configured and models:public:v1 was newly created with 0 groups deleted, use Worker delete fallback
    const needsWorkerKvInvalidate =
      !this.kvAdapter &&
      this.trackedKvKeys.has('models:public:v1') &&
      this.baselineKvSnapshots.get('models:public:v1')?.existedBefore !== true &&
      this.groupIds.size === 0 &&
      this.providerIds.size > 0;
    const remainingProviderIds = new Set(this.providerIds);

    await runStep('delete_providers', async () => {
      if (needsWorkerKvInvalidate) {
        const firstProvId = remainingProviderIds.values().next().value as string | undefined;
        if (firstProvId) {
          const res = await this.client.admin('DELETE', `/admin/v1/providers/${firstProvId}`);
          if (res.status === 200 || res.status === 404) {
            remainingProviderIds.delete(firstProvId);
          }
        }
      }
      await deleteRowsByExactIds(this.d1, 'providers', 'id', remainingProviderIds);
    });
    await runStep('delete_keys', () => deleteRowsByExactIds(this.d1, 'gateway_clients', 'id', this.keyIds).then(() => {}));
    await runStep('delete_usage_events', () => deleteRowsByExactIds(this.d1, 'usage_events', 'id', this.usageEventIds).then(() => {}));
    await runStep('delete_gateway_requests', () => deleteRowsByExactIds(this.d1, 'gateway_requests', 'id', this.requestIds).then(() => {}));
    await runStep('delete_quota_snapshots', () => deleteRowsByExactIds(this.d1, 'quota_snapshots', 'id', this.quotaSnapshotIds).then(() => {}));
    await runStep('delete_alerts', () => deleteRowsByExactIds(this.d1, 'alert_events', 'id', this.alertIds).then(() => {}));
    await runStep('delete_audits', () => deleteRowsByExactIds(this.d1, 'audit_events', 'id', this.auditIds).then(() => {}));
    await runStep('delete_hosting_metrics', () => deleteRowsByExactIds(this.d1, 'hosting_metrics', 'id', this.hostingMetricIds).then(() => {}));
    await runStep('delete_reservations', () => deleteRowsByExactIds(this.d1, 'd1_write_reservations', 'id', this.reservationIds).then(() => {}));

    await runStep('delete_usage_daily', async () => {
      const seen = new Set<string>();
      for (const k of this.usageDailyKeys) {
        const dedup = `${k.date}|${k.providerId}|${k.credentialId}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        await this.d1.execute(
          `DELETE FROM usage_daily WHERE date = ${sqlLit(k.date)} AND provider_id = ${sqlLit(k.providerId)} AND credential_id = ${sqlLit(k.credentialId)};`,
        );
      }
    });

    await runStep('restore_synthetic_budget_dates', async () => {
      for (const snap of this.syntheticBudgetSnapshots.values()) {
        if (snap.existedBefore && snap.row) {
          await this.d1.execute(
            `UPDATE d1_write_budget_daily SET
               reserved_writes = ${sqlLit(snap.row.reserved_writes)},
               observed_writes = ${sqlLit(snap.row.observed_writes)},
               estimated_writes = ${sqlLit(snap.row.estimated_writes)},
               highest_stage_alert = ${sqlLit(snap.row.highest_stage_alert)},
               updated_at = ${sqlLit(snap.row.updated_at)}
             WHERE utc_date = ${sqlLit(snap.utcDate)};`,
          );
        } else {
          await this.d1.execute(
            `DELETE FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(snap.utcDate)};`,
          );
        }
      }
    });

    if (this.shouldRestoreTodayBudget && this.todayBudgetDate) {
      const utcDate = this.todayBudgetDate;
      const snap = this.todayBudgetSnapshot;
      await runStep('restore_today_budget', async () => {
        const conc = await this.detectConcurrentTodayActivity();
        if (conc.concurrent) {
          throw new Error(
            `CONCURRENT_BUDGET_WRITES_DETECTED: Refusing to overwrite today's d1_write_budget_daily row for ${utcDate} or claim exact restoration (${conc.reason}).`,
          );
        }
        if (!snap) {
          await this.d1.execute(`DELETE FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(utcDate)};`);
        } else {
          await this.d1.execute(
            `UPDATE d1_write_budget_daily SET
               reserved_writes = ${sqlLit(snap.reserved_writes)},
               observed_writes = ${sqlLit(snap.observed_writes)},
               estimated_writes = ${sqlLit(snap.estimated_writes)},
               highest_stage_alert = ${sqlLit(snap.highest_stage_alert)},
               updated_at = ${sqlLit(snap.updated_at)}
             WHERE utc_date = ${sqlLit(utcDate)};`,
          );
        }
      });
    }

    if (this.routingBaseline) {
      const routing = this.routingBaseline;
      await runStep('restore_routing_policy', async () => {
        const rRes = await this.client.admin('PATCH', '/admin/v1/routing', routing);
        assert(rRes.status === 200, `Failed to restore routing policy: HTTP ${rRes.status}`);
      });
    }

    if (this.settingsBaseline) {
      const base = this.settingsBaseline;
      await runStep('restore_settings_exact', async () => {
        const keysToRestore = [
          'security.d1_write_guard_enabled',
          'security.provider_host_allowlist',
          'plan.d1',
          'gateway.default_rate_limit_per_min',
          'admin.default_rate_limit_per_min',
        ];
        const updates: Record<string, unknown> = {};
        for (const k of keysToRestore) {
          if (Object.prototype.hasOwnProperty.call(base, k)) {
            updates[k] = base[k];
          }
        }
        if (Object.keys(updates).length > 0) {
          const res = await this.client.admin('PATCH', '/admin/v1/settings', { updates });
          assert(res.status === 200, `Failed to restore exact settings: HTTP ${res.status}`);
        }
      });
    }

    if (this.trackedKvKeys.size > 0) {
      await runStep('cleanup_tracked_kv_keys', async () => {
        if (!this.kvAdapter) {
          throw new Error(
            `KV_ADAPTER_REQUIRED: Cannot safely restore or delete tracked KV key(s) (${Array.from(this.trackedKvKeys).join(', ')}) without KvCleanupAdapter.`,
          );
        }
        for (const kvKey of this.trackedKvKeys) {
          const base = this.baselineKvSnapshots.get(kvKey);
          if (!base) {
            throw new Error(`KV_BASELINE_MISSING: Missing pre-test KV baseline snapshot for "${kvKey}".`);
          }
          const current = await this.kvAdapter.getSnapshot(kvKey);
          const currentExpiration = current.exists ? normalizeKvExpiration(current.expiration ?? null) : null;
          const currentMetadata = current.exists ? normalizeKvMetadata(current.metadata ?? null) : null;
          const currentFingerprint = await computeKvSnapshotFingerprint({
            exists: current.exists,
            valueSha256: current.valueSha256,
            metadata: currentMetadata,
            expiration: currentExpiration,
          });

          if (base.existedBefore) {
            if (typeof base.value !== 'string') {
              throw new Error(`KV_BASELINE_MISSING: Missing baseline value for pre-existing KV key "${kvKey}".`);
            }
            const baseValueSha256 = await computeSha256HexLocal(base.value);
            if (base.valueSha256 && base.valueSha256 !== baseValueSha256) {
              throw new Error(
                `KV_BASELINE_CORRUPT: Baseline valueSha256 mismatch for pre-existing KV key "${kvKey}".`,
              );
            }
            const baseMetadata = normalizeKvMetadata(base.metadata ?? null);
            const baseExpiration = normalizeKvExpiration(base.expiration ?? null);
            const baseFingerprint = await computeKvSnapshotFingerprint({
              exists: true,
              valueSha256: baseValueSha256,
              metadata: baseMetadata,
              expiration: baseExpiration,
            });
            if (base.fingerprint && base.fingerprint !== baseFingerprint) {
              throw new Error(
                `KV_BASELINE_CORRUPT: Baseline fingerprint mismatch for pre-existing KV key "${kvKey}".`,
              );
            }

            const unchangedValue =
              current.exists &&
              current.valueSha256 === baseValueSha256 &&
              stableJson(currentMetadata) === stableJson(baseMetadata) &&
              currentExpiration === baseExpiration &&
              currentFingerprint === baseFingerprint;
            if (unchangedValue) {
              continue;
            }

            const knownInvalidated = !current.exists && Boolean(base.invalidatedByTest ?? base.mutatedByTest);
            const knownTestRewrite =
              current.exists &&
              !base.testWriteInFlight &&
              typeof base.testWrittenFingerprint === 'string' &&
              base.testWrittenFingerprint.length > 0 &&
              currentFingerprint === base.testWrittenFingerprint;

            const nowRestoreSec = Math.ceil(this.nowFn() / 1000);
            if (!current.exists && baseExpiration !== null && baseExpiration <= nowRestoreSec) {
              throw new Error(
                `KV_RESTORE_FAILED: Pre-existing KV key "${kvKey}" naturally expired before cleanup (expiration=${baseExpiration}, nowSec=${nowRestoreSec}, testInvalidated=${knownInvalidated}); refusing to restore expired key as permanent.`,
              );
            }

            if (!knownInvalidated && !knownTestRewrite) {
              throw new Error(
                `CONCURRENT_KV_MODIFICATION_DETECTED: KV key "${kvKey}" changed externally during test/recovery (exists=${current.exists}, exp=${String(currentExpiration)} vs baseExp=${String(baseExpiration)}, fpMatch=${currentFingerprint === baseFingerprint}); refusing to overwrite.`,
              );
            }

            if (baseExpiration !== null) {
              if (baseExpiration <= nowRestoreSec) {
                throw new Error(
                  `KV_RESTORE_FAILED: Pre-existing KV key "${kvKey}" baseline expiration (${baseExpiration}) has elapsed (nowSec=${nowRestoreSec}); refusing to restore expired key as permanent.`,
                );
              }
              if (baseExpiration <= nowRestoreSec + CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS) {
                throw new Error(
                  `KV_RESTORE_FAILED: Pre-existing KV key "${kvKey}" baseline expiration (${baseExpiration}) is within Cloudflare's ${CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS}s minimum expiration window (nowSec=${nowRestoreSec}); refusing to drop TTL or restore as permanent.`,
                );
              }
            }

            await this.kvAdapter.putSnapshot(kvKey, {
              value: base.value,
              metadata: baseMetadata,
              expiration: baseExpiration,
            });
          } else {
            if (!current.exists) {
              continue;
            }
            const ownedByThisTest =
              !base.testWriteInFlight &&
              typeof base.testWrittenFingerprint === 'string' &&
              base.testWrittenFingerprint.length > 0 &&
              currentFingerprint === base.testWrittenFingerprint;
            if (!ownedByThisTest) {
              throw new Error(
                `CONCURRENT_KV_MODIFICATION_DETECTED: Pre-absent KV key "${kvKey}" now contains unowned/concurrently written data (exp=${String(currentExpiration)}, inFlight=${Boolean(base.testWriteInFlight)}); refusing to delete.`,
              );
            }
            await this.kvAdapter.delete(kvKey);
          }
        }
      });
    }

    // Pass 2: Clean audit_events generated by API cleanups/restores (group.delete, provider.delete, routing.update, settings.update) & owned rate_limit_windows
    await runStep('cleanup_post_restore_audits_and_rate_limits', async () => {
      await this.discoverGeneratedRecords();
      await deleteRowsByExactIds(this.d1, 'audit_events', 'id', this.auditIds);
      await deleteRowsByExactIds(this.d1, 'alert_events', 'id', this.alertIds);
      await this.cleanupOwnedRateLimitWindows();
    });

    if (errors.length > 0) {
      throw new Error(`Staging cleanup/restoration failed (${errors.length} error(s)):\n${errors.join('\n')}`);
    }

    if (this.journalWritten && !options?.preserveJournal) {
      await deleteRowsByExactIds(this.d1, 'audit_events', 'id', [`aud_${this.runId}`]);
      this.journalWritten = false;
    }
  }
}

export async function detectIncompleteRuns(d1: D1Executor): Promise<IncompleteRunRecord[]> {
  const rows = await d1.query<{
    id: string;
    resource_id: string | null;
    safe_metadata_json: string;
    created_at: number;
  }>(
    `SELECT id, resource_id, safe_metadata_json, created_at
     FROM audit_events
     WHERE resource_type = 'staging_verify_run' AND action = 'staging.verify.in_progress'
     ORDER BY created_at DESC;`,
  );

  const out: IncompleteRunRecord[] = [];
  for (const row of rows) {
    let parsed: StagingRunManifest;
    try {
      parsed = JSON.parse(String(row.safe_metadata_json)) as StagingRunManifest;
    } catch {
      throw new Error(`Corrupt staging_verify_run journal JSON on audit_events id="${row.id}".`);
    }
    const runId = String(row.resource_id ?? parsed.runId ?? '');
    if (!runId) {
      throw new Error(`Missing runId in staging_verify_run row "${row.id}".`);
    }
    out.push({
      auditId: String(row.id),
      runId,
      jobName: parsed.jobName || 'unknown',
      createdAt: Number(row.created_at ?? 0),
      manifest: parsed,
    });
  }
  return out;
}

async function queryExactIds(
  d1: D1Executor,
  table: string,
  col: string,
  ids: Iterable<string>,
): Promise<Array<Record<string, unknown>>> {
  const clean = Array.from(new Set(ids)).map((id) => assertSafeId(id, `${table}.${col}`));
  if (clean.length === 0) return [];
  const inList = clean.map((id) => sqlLit(id)).join(',');
  return d1.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${col} IN (${inList});`);
}

export async function recoverIncompleteRun(
  client: PacedAdminClient,
  d1: D1Executor,
  options: {
    targetRunId: string;
    ownerAuthorized: boolean;
    preserveEvidence: (evidence: RecoveryEvidenceBundle) => Promise<void> | void;
    kv?: KvCleanupAdapter;
    now?: () => number;
  },
): Promise<{ recoveredRunId: string; auditId: string }> {
  if (options.ownerAuthorized !== true) {
    throw new Error(
      'RECOVERY_UNAUTHORIZED: Abrupt-cancellation recovery cleanup requires explicit owner authorization.',
    );
  }
  const cleanRunId = assertSafeId(options.targetRunId, 'targetRunId');
  const incomplete = await detectIncompleteRuns(d1);
  const match = incomplete.find((r) => r.runId === cleanRunId);
  if (!match) {
    throw new Error(
      `INCOMPLETE_RUN_NOT_FOUND: No in-progress staging_verify_run journal found for runId="${cleanRunId}". Refusing prefix-based guessing.`,
    );
  }

  const m = match.manifest;
  const tracker = CleanupTracker.fromManifest(client, d1, m, { kv: options.kv, now: options.now });
  // Discover FK children strictly linked to recorded parent IDs BEFORE taking evidence snapshot
  await tracker.discoverGeneratedRecords();
  const fullManifest = tracker.toManifest();

  const budgetDates = Array.from(
    new Set([
      ...fullManifest.syntheticBudgetSnapshots.map((s) => s.utcDate),
      ...(fullManifest.todayBudgetDate ? [fullManifest.todayBudgetDate] : []),
    ]),
  );

  const evidence: RecoveryEvidenceBundle = {
    runId: match.runId,
    auditId: match.auditId,
    detectedAt: Date.now(),
    manifest: fullManifest,
    liveRows: {
      providers: await queryExactIds(d1, 'providers', 'id', fullManifest.providerIds),
      credentials: (await queryExactIds(d1, 'credentials', 'id', fullManifest.credentialIds)).map((row) => {
        const { encrypted_secret: _omit, ...masked } = row;
        return masked;
      }),
      fallbackGroups: await queryExactIds(d1, 'fallback_groups', 'id', fullManifest.groupIds),
      models: await queryExactIds(d1, 'models', 'id', fullManifest.modelIds),
      gatewayClients: await queryExactIds(d1, 'gateway_clients', 'id', fullManifest.keyIds),
      gatewayRequests: await queryExactIds(d1, 'gateway_requests', 'id', fullManifest.requestIds),
      quotaSnapshots: await queryExactIds(d1, 'quota_snapshots', 'id', fullManifest.quotaSnapshotIds ?? []),
      alertEvents: await queryExactIds(d1, 'alert_events', 'id', fullManifest.alertIds),
      hostingMetrics: await queryExactIds(d1, 'hosting_metrics', 'id', fullManifest.hostingMetricIds),
      auditEvents: await queryExactIds(d1, 'audit_events', 'id', fullManifest.auditIds),
      reservations: await queryExactIds(d1, 'd1_write_reservations', 'id', fullManifest.reservationIds),
      budgetDaily:
        budgetDates.length > 0
          ? await d1.query<Record<string, unknown>>(
              `SELECT * FROM d1_write_budget_daily WHERE utc_date IN (${budgetDates.map((d) => sqlLit(d)).join(',')});`,
            )
          : [],
      settings: await d1.query<Record<string, unknown>>('SELECT key, value_json, updated_at FROM settings ORDER BY key ASC;'),
    },
  };

  // Preserve evidence strictly BEFORE modifying or deleting any database rows
  await options.preserveEvidence(evidence);

  // If hosting refresh was in-flight at crash time, fail closed on any unattributed new hosting_metrics rows
  // BEFORE deleting or marking recovered so uncertain external metrics are never deleted by timestamp.
  let hostingRefreshUncertaintyError: Error | null = null;
  if (fullManifest.hostingRefreshInFlight) {
    const allCurrentMetrics = await d1.query<{ id: string }>(`SELECT id FROM hosting_metrics ORDER BY id ASC;`);
    const knownSet = new Set([
      ...(fullManifest.hostingRefreshBeforeIds ?? []),
      ...fullManifest.baselineExternalHostingMetricIds ?? [],
      ...fullManifest.hostingMetricIds,
    ]);
    const unattributed = allCurrentMetrics.map((r) => String(r.id)).filter((id) => !knownSet.has(id));
    if (unattributed.length > 0) {
      hostingRefreshUncertaintyError = new Error(
        `HOSTING_METRIC_OWNERSHIP_UNCERTAIN: Interrupted run had hosting_refresh in flight and ${unattributed.length} unattributed hosting_metrics row(s) (${unattributed.join(', ')}) exist; refusing timestamp deletion.`,
      );
    }
  }

  await tracker.cleanupAll({ preserveJournal: true });
  if (hostingRefreshUncertaintyError) {
    throw hostingRefreshUncertaintyError;
  }
  await d1.execute(`
    UPDATE audit_events
    SET action = 'staging.verify.recovered',
        safe_metadata_json = ${sqlLit(
          client.redact(
            JSON.stringify({
              recoveredRunId: match.runId,
              recoveredAt: Date.now(),
              recoveredCounts: {
                providers: fullManifest.providerIds.length,
                credentials: fullManifest.credentialIds.length,
                groups: fullManifest.groupIds.length,
                models: fullManifest.modelIds.length,
                keys: fullManifest.keyIds.length,
                requests: fullManifest.requestIds.length,
                quotaSnapshots: (fullManifest.quotaSnapshotIds ?? []).length,
                alerts: fullManifest.alertIds.length,
                hostingMetrics: fullManifest.hostingMetricIds.length,
                audits: fullManifest.auditIds.length,
                reservations: fullManifest.reservationIds.length,
              },
            }),
          ),
        )}
    WHERE id = ${sqlLit(match.auditId)};
  `);

  return { recoveredRunId: match.runId, auditId: match.auditId };
}

export async function verifyLiveStagingPreflightGate(
  client: PacedAdminClient,
  d1: D1Executor,
): Promise<void> {
  await d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);
  const incomplete = await detectIncompleteRuns(d1);
  if (incomplete.length > 0) {
    throw new Error(
      `INCOMPLETE_STAGING_RUNS_DETECTED: Found ${incomplete.length} incomplete prior staging verification run(s) (${incomplete.map((r) => r.runId).join(', ')}). Preserve evidence and run owner-authorized recovery first.`,
    );
  }
  const diag = await client.admin('GET', '/admin/v1/diagnostics');
  assert(diag.status === 200, `GET /admin/v1/diagnostics expected 200, got ${diag.status}`);
  const data = diag.json?.data as Record<string, unknown> | undefined;
  assert(data?.environment === 'staging', `Expected staging environment, got "${String(data?.environment)}"`);
}

export function newProbeId(prefix: string): string {
  const webCrypto = (globalThis as unknown as { crypto?: { randomUUID(): string } }).crypto;
  if (!webCrypto?.randomUUID) {
    throw new Error('Web Crypto randomUUID() is unavailable in this runtime.');
  }
  return `${prefix}_p1b_${webCrypto.randomUUID().slice(0, 12)}`;
}
