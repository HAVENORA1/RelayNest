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

export function createWranglerD1Executor(params: {
  databaseName: string;
  accountId: string;
  apiToken: string;
  cwd?: string;
}): D1Executor {
  const proc = getNodeProcess();
  const runSqlJson = async (
    sql: string,
  ): Promise<Array<{ results?: Array<Record<string, unknown>> }>> => {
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
    const out = await new Promise<string>((resolve, reject) => {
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
    return JSON.parse(out) as Array<{ results?: Array<Record<string, unknown>> }>;
  };

  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
      const parsed = await runSqlJson(sql);
      return (parsed[0]?.results ?? []) as T[];
    },
    async execute(sql: string): Promise<void> {
      await runSqlJson(sql);
    },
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
  };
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
  knownSecrets?: string[];
}

export class PacedAdminClient {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly transport: HttpTransport;
  private readonly minIntervalMs: number;
  private readonly secretMaskList: string[];
  private lastAdminCallMs = 0;

  constructor(opts: PacedAdminClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.adminToken = opts.adminToken;
    this.transport = opts.transport;
    this.minIntervalMs = opts.minIntervalMs ?? 2200;
    this.secretMaskList = [opts.adminToken, ...(opts.knownSecrets ?? [])];
  }

  registerSecret(secret: string): void {
    if (secret && !this.secretMaskList.includes(secret)) {
      this.secretMaskList.push(secret);
    }
  }

  async admin(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<HttpResponseData> {
    const elapsed = Date.now() - this.lastAdminCallMs;
    if (this.lastAdminCallMs > 0 && elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    this.lastAdminCallMs = Date.now();
    const res = await this.transport.request(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.adminToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after') ?? '11');
      const waitMs = Math.min(20_000, Math.max(2000, (Number.isFinite(retryAfter) ? retryAfter : 11) * 1000));
      await sleep(waitMs);
      this.lastAdminCallMs = Date.now();
      return this.transport.request(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.adminToken}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    }
    return res;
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

export interface SnapshotBudgetRow {
  utc_date: string;
  reserved_writes: number;
  observed_writes: number;
  estimated_writes: number;
  highest_stage_alert: number;
  updated_at: number;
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
  readonly modelIds = new Set<string>();
  readonly credentialIds = new Set<string>();
  readonly groupIds = new Set<string>();
  readonly providerIds = new Set<string>();
  readonly keyIds = new Set<string>();
  readonly requestIds = new Set<string>();
  readonly usageEventIds = new Set<string>();
  readonly alertIds = new Set<string>();
  readonly auditIds = new Set<string>();
  readonly hostingMetricIds = new Set<string>();
  readonly reservationIds = new Set<string>();
  readonly usageDailyKeys: Array<{ date: string; providerId: string; credentialId: string }> = [];
  readonly syntheticBudgetDates = new Set<string>();

  private settingsBaseline: Record<string, unknown> | null = null;
  private routingBaseline: SnapshotRoutingPolicy | null = null;
  private todayBudgetDate: string | null = null;
  private todayBudgetSnapshot: SnapshotBudgetRow | null = null;
  private shouldRestoreTodayBudget = false;
  private testStartedMs = Date.now();

  constructor(
    private readonly client: PacedAdminClient,
    private readonly d1: D1Executor,
  ) {}

  markStart(): void {
    this.testStartedMs = Date.now();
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
  }

  trackUsageDailyKey(date: string, providerId: string, credentialId: string): void {
    this.usageDailyKeys.push({
      date: assertSafeUtcDate(date),
      providerId: assertSafeId(providerId, 'usage_daily.provider_id'),
      credentialId: assertSafeId(credentialId, 'usage_daily.credential_id'),
    });
  }

  trackSyntheticBudgetDate(utcDate: string): void {
    const clean = assertSafeUtcDate(utcDate);
    if (clean >= '2020-01-01') {
      throw new Error(`Synthetic budget date must be strictly historical (< 2020-01-01), got "${clean}".`);
    }
    this.syntheticBudgetDates.add(clean);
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

  async cleanupAll(): Promise<void> {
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
    await runStep('delete_providers', () => deleteRowsByExactIds(this.d1, 'providers', 'id', this.providerIds).then(() => {}));
    await runStep('delete_keys', () => deleteRowsByExactIds(this.d1, 'gateway_clients', 'id', this.keyIds).then(() => {}));
    await runStep('delete_usage_events', () => deleteRowsByExactIds(this.d1, 'usage_events', 'id', this.usageEventIds).then(() => {}));
    await runStep('delete_gateway_requests', () => deleteRowsByExactIds(this.d1, 'gateway_requests', 'id', this.requestIds).then(() => {}));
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

    await runStep('delete_synthetic_budget_dates', async () => {
      for (const d of this.syntheticBudgetDates) {
        await this.d1.execute(`DELETE FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(d)};`);
      }
    });

    if (this.shouldRestoreTodayBudget && this.todayBudgetDate) {
      const utcDate = this.todayBudgetDate;
      const snap = this.todayBudgetSnapshot;
      await runStep('restore_today_budget', async () => {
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

    if (errors.length > 0) {
      throw new Error(`Staging cleanup/restoration failed (${errors.length} error(s)):\n${errors.join('\n')}`);
    }
  }
}

export async function verifyLiveStagingPreflightGate(
  client: PacedAdminClient,
  d1: D1Executor,
): Promise<void> {
  await d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);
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
