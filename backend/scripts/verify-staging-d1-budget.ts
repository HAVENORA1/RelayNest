/// <reference types="@cloudflare/workers-types" />
/**
 * RelayNest Phase D1 — Non-Destructive Real Cloudflare Staging D1 & Worker Verification
 *
 * Targets ONLY `relaynest-db-staging` (fa9d6e73-3dd8-401d-84df-969e2a84912e) and `relaynest-staging`.
 * Never prints secrets, never touches production, and restores/cleans only its own probe records.
 */

declare const process: {
  env: Record<string, string | undefined>;
  exit(code?: number): never;
};

import { createContainer } from '../src/container';
import type { Env } from '../src/types';
import { WriteBudgetRepository } from '../src/repositories/write-budget.repository';
import { TrackedD1Database } from '../src/utils/tracked-d1';
import { sha256Hex } from '../src/utils/crypto';
import { utcDateString } from '../src/utils/time';

const EXPECTED_STAGING_DB_ID = 'fa9d6e73-3dd8-401d-84df-969e2a84912e';
const EXPECTED_STAGING_DB_NAME = 'relaynest-db-staging';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${msg}`);
  }
}

interface D1QueryMeta {
  rows_read?: number;
  rows_written?: number;
  changes?: number;
  changed_db?: boolean;
  duration?: number;
}

class RemoteStagingD1Database implements D1Database {
  faultPattern: RegExp | null = null;
  faultCountdown = 0;
  metrics = {
    apiCalls: 0,
    sqlStatements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    changes: 0,
  };

  constructor(
    private readonly accountId: string,
    private readonly apiToken: string,
    private readonly databaseId: string,
  ) {}

  snapshotMetrics() {
    return { ...this.metrics };
  }

  diffMetrics(since: ReturnType<RemoteStagingD1Database['snapshotMetrics']>) {
    return {
      apiCalls: this.metrics.apiCalls - since.apiCalls,
      sqlStatements: this.metrics.sqlStatements - since.sqlStatements,
      rowsRead: this.metrics.rowsRead - since.rowsRead,
      rowsWritten: this.metrics.rowsWritten - since.rowsWritten,
      changes: this.metrics.changes - since.changes,
    };
  }

  private checkInjectedFault(sql: string) {
    if (this.faultPattern && this.faultPattern.test(sql)) {
      if (this.faultCountdown > 0) {
        this.faultCountdown -= 1;
        if (this.faultCountdown === 0) {
          this.faultPattern = null;
        }
      }
      throw new Error('Simulated remote D1 storage unavailability');
    }
  }

  async verifyStagingIdentity(): Promise<{ name: string; uuid: string; region?: string }> {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${this.databaseId}`,
      {
        headers: {
          authorization: `Bearer ${this.apiToken}`,
          'content-type': 'application/json',
        },
      },
    );
    const json = (await res.json()) as {
      success: boolean;
      errors?: Array<{ message: string }>;
      result?: { name: string; uuid: string; running_in_region?: string };
    };
    if (!res.ok || !json.success || !json.result) {
      throw new Error(`Failed to verify D1 DB identity (${res.status}): ${JSON.stringify(json.errors)}`);
    }
    assert(
      json.result.uuid === EXPECTED_STAGING_DB_ID && json.result.name === EXPECTED_STAGING_DB_NAME,
      `Refusing non-staging DB target: name=${json.result.name}, uuid=${json.result.uuid}`,
    );
    return {
      name: json.result.name,
      uuid: json.result.uuid,
      region: json.result.running_in_region,
    };
  }

  async executeHttp(payload: Record<string, unknown>): Promise<Array<{ results: Record<string, unknown>[]; success: boolean; meta?: D1QueryMeta }>> {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${this.databaseId}/query`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
    );
    const json = (await res.json()) as {
      success: boolean;
      errors?: Array<{ message: string; code?: number }>;
      result?: Array<{ results: Record<string, unknown>[]; success: boolean; meta?: D1QueryMeta }>;
    };
    if (!res.ok || !json.success || !Array.isArray(json.result)) {
      throw new Error(`Cloudflare D1 query error (${res.status}): ${JSON.stringify(json.errors)}`);
    }
    return json.result;
  }

  prepare(query: string): D1PreparedStatement {
    return new RemoteD1PreparedStatement(this, query, []);
  }

  async runSingle<T = unknown>(sql: string, params: unknown[]): Promise<D1Result<T>> {
    this.checkInjectedFault(sql);
    this.metrics.apiCalls += 1;
    this.metrics.sqlStatements += 1;
    const items = await this.executeHttp({ sql, params: params.map(normalizeParam) });
    const item = items[0]!;
    this.recordMeta(item.meta);
    return toD1Result<T>(item);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const batchItems: Array<{ sql: string; params: unknown[] }> = [];
    for (const st of statements) {
      const s = st as unknown as { __sql?: string; __params?: unknown[] };
      const sql = s.__sql ?? '';
      this.checkInjectedFault(sql);
      batchItems.push({ sql, params: (s.__params ?? []).map(normalizeParam) });
    }
    this.metrics.apiCalls += 1;
    this.metrics.sqlStatements += batchItems.length;
    const resItems = await this.executeHttp({ batch: batchItems });
    for (const item of resItems) {
      this.recordMeta(item.meta);
    }
    return resItems.map((it) => toD1Result<T>(it));
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.metrics.apiCalls += 1;
    this.metrics.sqlStatements += 1;
    const res = await this.executeHttp({ sql: query, params: [] });
    for (const item of res) this.recordMeta(item.meta);
    return { count: res.length, duration: Number(res[0]?.meta?.duration ?? 0) };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  withSession(): D1DatabaseSession {
    throw new Error('withSession not used in staging verifier');
  }

  private recordMeta(meta?: D1QueryMeta) {
    if (!meta) return;
    this.metrics.rowsRead += Number(meta.rows_read ?? 0);
    this.metrics.rowsWritten += Number(meta.rows_written ?? 0);
    this.metrics.changes += Number(meta.changes ?? 0);
  }
}

class RemoteD1PreparedStatement implements D1PreparedStatement {
  readonly __sql: string;
  readonly __params: unknown[];

  constructor(
    private readonly db: RemoteStagingD1Database,
    sql: string,
    params: unknown[],
  ) {
    this.__sql = sql;
    this.__params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new RemoteD1PreparedStatement(this.db, this.__sql, values);
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await this.db.runSingle<Record<string, unknown>>(this.__sql, this.__params);
    const row = res.results?.[0];
    if (!row) return null;
    if (colName !== undefined) return (row[colName] as T) ?? null;
    return row as unknown as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.db.runSingle<T>(this.__sql, this.__params);
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.db.runSingle<T>(this.__sql, this.__params);
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(): Promise<T[]> {
    const res = await this.db.runSingle<Record<string, unknown>>(this.__sql, this.__params);
    return (res.results ?? []).map((r) => Object.values(r)) as unknown as T[];
  }
}

function normalizeParam(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function toD1Result<T>(item: { results?: Record<string, unknown>[]; success: boolean; meta?: D1QueryMeta }): D1Result<T> {
  if (!item.success) {
    throw new Error('Cloudflare D1 query returned success=false');
  }
  return {
    results: (item.results ?? []) as T[],
    success: true,
    meta: {
      duration: Number(item.meta?.duration ?? 0),
      size_after: 0,
      rows_read: Number(item.meta?.rows_read ?? 0),
      rows_written: Number(item.meta?.rows_written ?? 0),
      last_row_id: 0,
      changed_db: Boolean(item.meta?.changed_db ?? false),
      changes: Number(item.meta?.changes ?? 0),
    },
  };
}

async function main() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
  const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? '';
  const stagingUrl = (process.env.STAGING_URL ?? '').replace(/\/+$/, '');
  const stagingAdmin = process.env.STAGING_ADMIN ?? '';
  const stagingEncKey = process.env.STAGING_ENC_KEY ?? '';

  assert(accountId && apiToken, 'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required in CI');
  assert(stagingUrl.startsWith('https://relaynest-staging.'), `Unexpected staging URL: ${stagingUrl}`);
  assert(stagingAdmin.startsWith('rna_'), 'Missing STAGING_ADMIN');
  assert(stagingEncKey.length > 0, 'Missing STAGING_ENC_KEY');

  const remoteD1 = new RemoteStagingD1Database(accountId, apiToken, EXPECTED_STAGING_DB_ID);
  const dbInfo = await remoteD1.verifyStagingIdentity();
  console.log('=== 1. STAGING DB CONFIRMED ===', JSON.stringify(dbInfo));

  // Verify Migration 0004 schema & index on real relaynest-db-staging
  const tables = await remoteD1
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  const tableNames = tables.results.map((r) => r.name);
  assert(tableNames.includes('d1_write_budget_daily'), 'd1_write_budget_daily missing');
  assert(tableNames.includes('d1_write_reservations'), 'd1_write_reservations missing');
  const idx = await remoteD1
    .prepare("SELECT name FROM pragma_index_list('d1_write_reservations')")
    .all<{ name: string }>();
  assert(idx.results.some((r) => r.name === 'idx_d1_write_reservations_recover'), 'recovery index missing');
  console.log('=== 2. MIGRATION 0004 SCHEMA VERIFIED ===', JSON.stringify({
    tablesCount: tableNames.length,
    indexesOnReservations: idx.results.map((r) => r.name),
  }));

  const runTag = `stg_probe_${Date.now()}`;
  const createdReservationIds: string[] = [];
  const createdProviderIds: string[] = [];
  const createdGroupIds: string[] = [];
  const createdModelIds: string[] = [];
  const createdKeyIds: string[] = [];
  const createdRequestIds: string[] = [];
  const runStartMs = Date.now() - 5000;
  const todayUtc = utcDateString(Date.now());
  const repo = new WriteBudgetRepository(remoteD1);

  const preExistingTodayDaily = await repo.getDailyStatus(todayUtc);

  const safeAdminReq = async (path: string, init?: { method?: string; body?: unknown }) => {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await fetch(`${stagingUrl}${path}`, {
        method: init?.method ?? 'GET',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${stagingAdmin}`,
        },
        body: init?.body ? JSON.stringify(init.body) : undefined,
      });
      if (res.status === 429 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 11_000));
        continue;
      }
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    }
    throw new Error(`Admin request to ${path} failed repeatedly due to rate limiting`);
  };

  // Snapshot settings before touching staging config
  const origSettingsRes = await safeAdminReq('/admin/v1/settings');
  assert(origSettingsRes.status === 200, `Failed to read staging settings: ${origSettingsRes.status}`);
  const origData = (origSettingsRes.json?.data ?? {}) as Record<string, unknown>;
  const origGuard = origData['security.d1_write_guard_enabled'] ?? false;
  const origPlanD1 = origData['plan.d1'] ?? { name: 'Free', rows_written_per_day: 100000, verified: false };
  const origAdminLimit = origData['admin.default_rate_limit_per_min'] ?? 120;
  const origGwLimit = origData['gateway.default_rate_limit_per_min'] ?? 60;

  try {
    // ---------------------------------------------------------
    // PART A: Real D1 Reservation, Concurrency, Heartbeat, Recovery & Telemetry via Remote D1 HTTP API
    // ---------------------------------------------------------
    const trackedDb = new TrackedD1Database(remoteD1);
    const adminHash = await sha256Hex(stagingAdmin);
    const fakeEnv: Env = {
      DB: trackedDb,
      CREDENTIAL_ENCRYPTION_KEY: stagingEncKey,
      OWNER_ADMIN_TOKEN_HASH: adminHash,
      ENVIRONMENT: 'staging',
    };

    const telemetryReport: Record<string, unknown> = {};

    const d1M0 = remoteD1.snapshotMetrics();
    const t0 = Date.parse('2099-12-11T23:59:50.000Z');
    const rsv1Id = `${runTag}_r1`;
    createdReservationIds.push(rsv1Id);
    const res1 = await repo.reserveAtomic({
      reservationId: rsv1Id,
      requestId: `${runTag}_req1`,
      utcDate: '2099-12-11',
      reserveAmount: 60,
      isStreaming: false,
      expiresAt: t0 + 30_000,
      dailyLimit: 200,
      hardStopCap: 199,
      seedBaselineWrites: 0,
      now: t0,
    });
    assert(res1.accepted && res1.daily?.reserved_writes === 60, 'res1 reserveAtomic failed');
    telemetryReport.reserveCold = {
      actualD1: remoteD1.diffMetrics(d1M0),
      batchReportedMetaRowsWritten: res1.metaRowsWritten,
    };

    const d1Conc0 = remoteD1.snapshotMetrics();
    const concRes = await Promise.all(
      [1, 2, 3, 4].map((idx) => {
        const id = `${runTag}_conc_${idx}`;
        createdReservationIds.push(id);
        return repo.reserveAtomic({
          reservationId: id,
          requestId: `${runTag}_creq_${idx}`,
          utcDate: '2099-12-11',
          reserveAmount: 60,
          isStreaming: false,
          expiresAt: t0 + 30_000,
          dailyLimit: 200,
          hardStopCap: 199,
          seedBaselineWrites: 0,
          now: t0 + idx,
        });
      }),
    );
    const concAccepted = concRes.filter((r) => r.accepted).length;
    assert(concAccepted === 2, `Expected 2 concurrent reservations accepted, got ${concAccepted}`);
    telemetryReport.concurrent4ReserveBurst = {
      accepted: concAccepted,
      rejected: 4 - concAccepted,
      actualD1: remoteD1.diffMetrics(d1Conc0),
    };

    const d1Up0 = remoteD1.snapshotMetrics();
    const upOk = await repo.upgradeReservationToStreaming({
      reservationId: rsv1Id,
      utcDate: '2099-12-11',
      prevReservedWrites: 60,
      additionalReserve: 12,
      nextExpiresAt: t0 + 90_000,
      hardStopCap: 199,
      now: t0 + 50,
    });
    assert(upOk, 'upgradeReservationToStreaming failed');
    telemetryReport.upgradeToStreaming = remoteD1.diffMetrics(d1Up0);

    const d1Hb0 = remoteD1.snapshotMetrics();
    const hbOk = await repo.heartbeatReservation({
      reservationId: rsv1Id,
      nextExpiresAt: t0 + 180_000,
      heartbeatPhysicalCost: 2,
      now: t0 + 1000,
    });
    assert(hbOk.active && hbOk.heartbeatsWrites === 2, 'heartbeatReservation failed');
    telemetryReport.singleHeartbeatUpdate = remoteD1.diffMetrics(d1Hb0);

    const d1Rec0 = remoteD1.snapshotMetrics();
    const rec1 = await repo.reconcileReservation({
      reservationId: rsv1Id,
      utcDate: '2099-12-11',
      reservedAmount: 72,
      observedDelta: 30,
      estimatedDelta: 30,
      now: t0 + 15_000,
    });
    const recDup = await repo.reconcileReservation({
      reservationId: rsv1Id,
      utcDate: '2099-12-11',
      reservedAmount: 72,
      observedDelta: 30,
      estimatedDelta: 30,
      now: t0 + 16_000,
    });
    assert(rec1 === true && recDup === false, 'reconcile / duplicate reconcile check failed');
    telemetryReport.reconcilePlusDup = remoteD1.diffMetrics(d1Rec0);

    // Midnight UTC rollover separation check (2099-12-12 vs 2099-12-11)
    const rsvNextDay = `${runTag}_r2`;
    createdReservationIds.push(rsvNextDay);
    const tNext = Date.parse('2099-12-12T00:00:02.000Z');
    const resNext = await repo.reserveAtomic({
      reservationId: rsvNextDay,
      requestId: `${runTag}_req2`,
      utcDate: '2099-12-12',
      reserveAmount: 40,
      isStreaming: false,
      expiresAt: tNext + 30_000,
      dailyLimit: 200,
      hardStopCap: 199,
      seedBaselineWrites: 0,
      now: tNext,
    });
    assert(resNext.accepted, '2099-12-12 reservation failed');
    await repo.reconcileReservation({
      reservationId: rsvNextDay,
      utcDate: '2099-12-12',
      reservedAmount: 40,
      observedDelta: 18,
      estimatedDelta: 18,
      now: tNext + 200,
    });

    const d1Recov0 = remoteD1.snapshotMetrics();
    const concAcceptedIds = [1, 2, 3, 4]
      .filter((_idx, i) => concRes[i]!.accepted)
      .map((idx) => `${runTag}_conc_${idx}`);
    const targetExpId = concAcceptedIds[0]!;
    const earlyRecov = await repo.recoverSingleReservation({
      reservationId: targetExpId,
      utcDate: '2099-12-11',
      reservedAmount: 60,
      settledPhysicalWrites: 14,
      cutoffNow: t0 + 10_000,
      now: t0 + 10_000,
    });
    const expRecov = await repo.recoverSingleReservation({
      reservationId: targetExpId,
      utcDate: '2099-12-11',
      reservedAmount: 60,
      settledPhysicalWrites: 14,
      cutoffNow: t0 + 35_000,
      now: t0 + 35_000,
    });
    const dupExpRecov = await repo.recoverSingleReservation({
      reservationId: targetExpId,
      utcDate: '2099-12-11',
      reservedAmount: 60,
      settledPhysicalWrites: 14,
      cutoffNow: t0 + 36_000,
      now: t0 + 36_000,
    });
    assert(!earlyRecov && expRecov && !dupExpRecov, 'Recovery lifecycle checks failed');
    telemetryReport.recoveryLifecycle = remoteD1.diffMetrics(d1Recov0);

    const targetDualId = concAcceptedIds[1]!;
    const [dualA, dualB] = await Promise.all([
      repo.recoverSingleReservation({
        reservationId: targetDualId,
        utcDate: '2099-12-11',
        reservedAmount: 60,
        settledPhysicalWrites: 14,
        cutoffNow: t0 + 35_000,
        now: t0 + 35_000,
      }),
      repo.recoverSingleReservation({
        reservationId: targetDualId,
        utcDate: '2099-12-11',
        reservedAmount: 60,
        settledPhysicalWrites: 14,
        cutoffNow: t0 + 35_000,
        now: t0 + 35_000,
      }),
    ]);
    assert((dualA ? 1 : 0) + (dualB ? 1 : 0) === 1, 'Dual recovery race allowed double recovery');
    const dec11Final = await repo.getDailyStatus('2099-12-11');
    const dec12Final = await repo.getDailyStatus('2099-12-12');
    assert(dec11Final?.reserved_writes === 0 && dec12Final?.reserved_writes === 0, 'Reserved writes leaked');

    console.log('=== 3. DIRECT STAGING D1 TELEMETRY ===', JSON.stringify({
      telemetryReport,
      dec11Final,
      dec12Final,
    }));

    // ---------------------------------------------------------
    // PART B: Live Deployed Staging Worker (`relaynest-staging`) End-to-End Tests
    // ---------------------------------------------------------
    await new Promise((r) => setTimeout(r, 11_000));
    const patchOn = await safeAdminReq('/admin/v1/settings', {
      method: 'PATCH',
      body: {
        updates: {
          'security.d1_write_guard_enabled': true,
          'plan.d1': { name: 'Free', rows_written_per_day: 100000, verified: false },
          'admin.default_rate_limit_per_min': 500,
          'gateway.default_rate_limit_per_min': 500,
        },
      },
    });
    assert(patchOn.status === 200, `Failed to enable guard on staging worker: ${patchOn.status}`);

    const prov1Res = await safeAdminReq('/admin/v1/providers', {
      method: 'POST',
      body: {
        name: `${runTag}_p1`,
        base_url: 'https://probe1.invalid/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        enabled: true,
        priority: 1,
        timeout_ms: 5000,
        fallback_enabled: true,
      },
    });
    assert(prov1Res.status === 201, `Create p1 failed: ${prov1Res.text}`);
    const p1Id = (prov1Res.json!.data as { id: string }).id;
    createdProviderIds.push(p1Id);

    const prov2Res = await safeAdminReq('/admin/v1/providers', {
      method: 'POST',
      body: {
        name: `${runTag}_p2`,
        base_url: 'https://probe2.invalid/v1',
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        enabled: true,
        priority: 2,
        timeout_ms: 5000,
        fallback_enabled: true,
      },
    });
    assert(prov2Res.status === 201, `Create p2 failed: ${prov2Res.text}`);
    const p2Id = (prov2Res.json!.data as { id: string }).id;
    createdProviderIds.push(p2Id);

    await safeAdminReq(`/admin/v1/providers/${p1Id}/credentials`, {
      method: 'POST',
      body: { label: `${runTag}_c1`, secret: 'sk-stg-probe-placeholder-1' },
    });
    await safeAdminReq(`/admin/v1/providers/${p2Id}/credentials`, {
      method: 'POST',
      body: { label: `${runTag}_c2`, secret: 'sk-stg-probe-placeholder-2' },
    });

    const grpRes = await safeAdminReq('/admin/v1/groups', {
      method: 'POST',
      body: { public_id: `${runTag}-free`, display_name: 'Staging Budget Probe Group' },
    });
    assert(grpRes.status === 201, `Create group failed: ${grpRes.text}`);
    const grpId = (grpRes.json!.data as { id: string }).id;
    createdGroupIds.push(grpId);

    const m1Res = await safeAdminReq('/admin/v1/models', {
      method: 'POST',
      body: {
        provider_id: p1Id,
        group_id: grpId,
        upstream_model_id: 'probe-model-1',
        display_name: 'Probe Model 1',
        cost_class: 'free',
        capabilities: {
          text_chat: true,
          streaming: true,
          params: { temperature: true },
        },
      },
    });
    assert(m1Res.status === 201, `Create m1 failed: ${m1Res.text}`);
    createdModelIds.push((m1Res.json!.data as { id: string }).id);
    const m2Res = await safeAdminReq('/admin/v1/models', {
      method: 'POST',
      body: {
        provider_id: p2Id,
        group_id: grpId,
        upstream_model_id: 'probe-model-2',
        display_name: 'Probe Model 2',
        cost_class: 'free',
        capabilities: {
          text_chat: true,
          streaming: true,
          params: { temperature: true },
        },
      },
    });
    assert(m2Res.status === 201, `Create m2 failed: ${m2Res.text}`);
    createdModelIds.push((m2Res.json!.data as { id: string }).id);

    const keyRes = await safeAdminReq('/admin/v1/keys', {
      method: 'POST',
      body: { label: `${runTag}_key` },
    });
    const keyData = keyRes.json!.data as { id: string; key: string };
    createdKeyIds.push(keyData.id);
    const gwKey = keyData.key;

    const workerPreDaily = await repo.getDailyStatus(todayUtc);
    const baseObs = workerPreDaily?.observed_writes ?? 0;
    const baseEst = workerPreDaily?.estimated_writes ?? 0;

    // Multi-attempt request on REAL Cloudflare Worker (`relaynest-staging`)
    const gwRes = await fetch(`${stagingUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${gwKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: `${runTag}-free`,
        messages: [{ role: 'user', content: 'staging-worker-d1-write-probe' }],
      }),
    });
    const gwReqId = gwRes.headers.get('x-request-id') ?? '';
    if (gwReqId) createdRequestIds.push(gwReqId);
    const gwText = await gwRes.text();
    assert(gwRes.status === 502, `Expected 502 across .invalid multi-attempt, got ${gwRes.status}: ${gwText}`);

    const afterMultiDaily = await repo.getDailyStatus(todayUtc);
    const workerObsDelta = (afterMultiDaily?.observed_writes ?? 0) - baseObs;
    const workerEstDelta = (afterMultiDaily?.estimated_writes ?? 0) - baseEst;
    assert(afterMultiDaily?.reserved_writes === 0, 'Worker left non-zero reserved_writes');
    assert(workerObsDelta > 0 && workerEstDelta > 0, 'Expected positive D1 write deltas in Worker');

    // Threshold warning & hard-stop check on real staging Worker
    const capLimit = Math.max(20, (afterMultiDaily?.observed_writes ?? 50));
    await safeAdminReq('/admin/v1/settings', {
      method: 'PATCH',
      body: {
        updates: {
          'plan.d1': { name: 'Free', rows_written_per_day: capLimit, verified: false },
        },
      },
    });
    const preHardStop = await repo.getDailyStatus(todayUtc);
    const hardStopRes = await fetch(`${stagingUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${gwKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: `${runTag}-free`,
        messages: [{ role: 'user', content: 'should-hard-stop-503' }],
      }),
    });
    const postHardStop = await repo.getDailyStatus(todayUtc);
    assert(hardStopRes.status === 503, `Expected 503 hard stop on staging Worker, got ${hardStopRes.status}`);
    assert(
      postHardStop?.observed_writes === preHardStop?.observed_writes &&
      postHardStop?.estimated_writes === preHardStop?.estimated_writes,
      'Hard-stop wrote unexpected D1 ledger changes',
    );

    console.log('=== 4. LIVE STAGING WORKER MEASUREMENTS ===', JSON.stringify({
      multiAttemptWorkerObsWrites: workerObsDelta,
      multiAttemptWorkerEstWrites: workerEstDelta,
      hardStopStatus: hardStopRes.status,
      hardStopZeroWriteDelta: postHardStop?.observed_writes === preHardStop?.observed_writes,
    }));

    // ---------------------------------------------------------
    // PART C: Request Patterns, Long SSE Stream, Heartbeat Outage & Failure Recovery against REAL `relaynest-db-staging`
    // ---------------------------------------------------------
    await safeAdminReq('/admin/v1/settings', {
      method: 'PATCH',
      body: {
        updates: {
          'plan.d1': { name: 'Free', rows_written_per_day: 100000, verified: false },
        },
      },
    });
    await remoteD1
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 0, estimated_writes = 0, highest_stage_alert = 0 WHERE utc_date = ?')
      .bind(todayUtc)
      .run();
    await remoteD1.prepare('UPDATE providers SET health_status = \'healthy\', circuit_open_until = NULL, consecutive_failures = 0 WHERE id IN (?, ?)').bind(p1Id, p2Id).run();
    await remoteD1.prepare('UPDATE credentials SET health_status = \'healthy\', cooldown_until = NULL, consecutive_failures = 0 WHERE provider_id IN (?, ?)').bind(p1Id, p2Id).run();

    const origFetch = globalThis.fetch;
    let mockMode: 'normal_ok' | 'fallback_ok' | 'sse_long' | 'sse_stall' = 'normal_ok';
    let stallCancelled = false;
    const enc = new TextEncoder();

    const mockStreamFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('probe1.invalid') && !url.includes('probe2.invalid')) {
        return origFetch(input, init);
      }
      if (mockMode === 'normal_ok') {
        return new Response(JSON.stringify({
          id: 'cmpl-stg-1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'normal ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (mockMode === 'fallback_ok') {
        if (url.includes('probe1.invalid')) {
          return new Response(JSON.stringify({ error: { message: 'probe1 failed' } }), { status: 503 });
        }
        return new Response(JSON.stringify({
          id: 'cmpl-stg-fb',
          choices: [{ index: 0, message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (mockMode === 'sse_long') {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode('data: {"id":"s1","choices":[{"index":0,"delta":{"role":"assistant","content":"hb1"}}]}\n\n'));
            await new Promise((r) => setTimeout(r, 1300));
            controller.enqueue(enc.encode('data: {"id":"s1","choices":[{"index":0,"delta":{"content":"hb2"}}]}\n\n'));
            await new Promise((r) => setTimeout(r, 1300));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('data: {"id":"s2","choices":[{"index":0,"delta":{"content":"head"}}]}\n\n'));
        },
        cancel() {
          stallCancelled = true;
        },
      });
      return new Response(stalled, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const { services } = createContainer(fakeEnv);
    globalThis.fetch = mockStreamFetch;
    const partCTelemetry: Record<string, unknown> = {};

    try {
      // Pattern 1: Normal 1-attempt request against real remote D1
      mockMode = 'normal_ok';
      const mNorm0 = remoteD1.snapshotMetrics();
      const normReqId = `${runTag}_norm`;
      createdRequestIds.push(normReqId);
      const rsvNorm = await services.writeBudget.beginGatewayReservation({
        requestId: normReqId,
        isStreaming: false,
        maxAttempts: 2,
        overallTimeoutMs: 10_000,
        streamMaxDurationMs: 20_000,
        trackedDb,
      });
      createdReservationIds.push(rsvNorm.reservationId);
      const normOut = await services.execution.executeChatCompletion({
        requestId: normReqId,
        requestStartMs: Date.now(),
        clientId: keyData.id,
        req: { model: `${runTag}-free`, stream: false, includeUsage: false, messages: [{ role: 'user', content: 'n1' }] },
        writeBudget: services.writeBudget,
        reservation: rsvNorm,
        trackedDb,
      });
      assert(normOut.mode === 'json' && normOut.status === 200, 'Normal pattern failed');
      await services.writeBudget.reconcile(rsvNorm, trackedDb);
      partCTelemetry.normalRequest = remoteD1.diffMetrics(mNorm0);

      // Pattern 2: Failed attempt + Successful fallback against real remote D1
      mockMode = 'fallback_ok';
      const mFb0 = remoteD1.snapshotMetrics();
      const fbReqId = `${runTag}_fb`;
      createdRequestIds.push(fbReqId);
      const rsvFb = await services.writeBudget.beginGatewayReservation({
        requestId: fbReqId,
        isStreaming: false,
        maxAttempts: 2,
        overallTimeoutMs: 10_000,
        streamMaxDurationMs: 20_000,
        trackedDb,
      });
      createdReservationIds.push(rsvFb.reservationId);
      const fbOut = await services.execution.executeChatCompletion({
        requestId: fbReqId,
        requestStartMs: Date.now(),
        clientId: keyData.id,
        req: { model: `${runTag}-free`, stream: false, includeUsage: false, messages: [{ role: 'user', content: 'fb1' }] },
        writeBudget: services.writeBudget,
        reservation: rsvFb,
        trackedDb,
      });
      assert(fbOut.mode === 'json' && fbOut.status === 200, 'Fallback pattern failed');
      await services.writeBudget.reconcile(rsvFb, trackedDb);
      partCTelemetry.failedAttemptThenFallback = remoteD1.diffMetrics(mFb0);

      // Reset health after p1 503 test
      await remoteD1.prepare('UPDATE providers SET health_status = \'healthy\', circuit_open_until = NULL, consecutive_failures = 0 WHERE id IN (?, ?)').bind(p1Id, p2Id).run();
      await remoteD1.prepare('UPDATE credentials SET health_status = \'healthy\', cooldown_until = NULL, consecutive_failures = 0 WHERE provider_id IN (?, ?)').bind(p1Id, p2Id).run();

      // Pattern 3: Long SSE stream + heartbeats + exact-once reconciliation
      mockMode = 'sse_long';
      const sseReqId = `${runTag}_sse_ok`;
      createdRequestIds.push(sseReqId);
      const sseStartM = remoteD1.snapshotMetrics();
      const sseWaits: Promise<unknown>[] = [];
      const rsvSse = await services.writeBudget.beginGatewayReservation({
        requestId: sseReqId,
        isStreaming: true,
        maxAttempts: 2,
        overallTimeoutMs: 10_000,
        streamMaxDurationMs: 20_000,
        heartbeatIntervalMs: 500,
        trackedDb,
      });
      createdReservationIds.push(rsvSse.reservationId);

      const outcome = await services.execution.executeChatCompletion({
        requestId: sseReqId,
        requestStartMs: Date.now(),
        clientId: keyData.id,
        req: { model: `${runTag}-free`, stream: true, includeUsage: false, messages: [{ role: 'user', content: 'sse' }] },
        ctx: { waitUntil: (p: Promise<unknown>) => sseWaits.push(p) },
        writeBudget: services.writeBudget,
        reservation: rsvSse,
        trackedDb,
        heartbeatIntervalMs: 500,
        leaseExtensionMs: 2500,
        heartbeatTimeoutMs: 4000,
      });
      assert(outcome.mode === 'stream', 'Expected SSE stream outcome');
      const sseBodyText = await new Response(outcome.stream).text();
      await Promise.all(sseWaits);
      const sseRsvRow = await repo.getReservationById(rsvSse.reservationId);
      assert(sseBodyText.includes('hb2') && sseBodyText.includes('[DONE]'), 'SSE chunks incomplete');
      assert(
        sseRsvRow?.status === 'reconciled' && sseRsvRow.heartbeats_writes >= 4,
        `SSE heartbeats/reconcile missing: ${JSON.stringify(sseRsvRow)}`,
      );
      partCTelemetry.longSseStream = {
        actualD1: remoteD1.diffMetrics(sseStartM),
        heartbeatsWrites: sseRsvRow.heartbeats_writes,
      };

      // Pattern 4: Transient D1 heartbeat blip recovers, Startup failure throws 503, Prolonged failure cancels stream
      // 4a: Startup failure
      mockMode = 'sse_stall';
      stallCancelled = false;
      const startFailId = `${runTag}_sse_sfail`;
      createdRequestIds.push(startFailId);
      const rsvStartFail = await services.writeBudget.beginGatewayReservation({
        requestId: startFailId,
        isStreaming: true,
        maxAttempts: 1,
        overallTimeoutMs: 10_000,
        streamMaxDurationMs: 20_000,
        heartbeatIntervalMs: 250,
        trackedDb,
      });
      createdReservationIds.push(rsvStartFail.reservationId);
      remoteD1.faultPattern = /RETURNING heartbeats_writes/;
      let startupBlocked = false;
      try {
        await services.execution.executeChatCompletion({
          requestId: startFailId,
          requestStartMs: Date.now(),
          clientId: keyData.id,
          req: { model: `${runTag}-free`, stream: true, includeUsage: false, messages: [{ role: 'user', content: 'sf' }] },
          writeBudget: services.writeBudget,
          reservation: rsvStartFail,
          trackedDb,
          heartbeatIntervalMs: 250,
          leaseExtensionMs: 900,
          heartbeatTimeoutMs: 1000,
        });
      } catch {
        startupBlocked = true;
      }
      remoteD1.faultPattern = null;
      await services.writeBudget.reconcile(rsvStartFail, trackedDb);
      assert(startupBlocked && stallCancelled, 'Startup heartbeat failure did not block SSE startup');

      // 4b: Prolonged heartbeat outage cancels active SSE stream
      stallCancelled = false;
      const failReqId = `${runTag}_sse_fail`;
      createdRequestIds.push(failReqId);
      const rsvFail = await services.writeBudget.beginGatewayReservation({
        requestId: failReqId,
        isStreaming: true,
        maxAttempts: 1,
        overallTimeoutMs: 10_000,
        streamMaxDurationMs: 20_000,
        heartbeatIntervalMs: 250,
        trackedDb,
      });
      createdReservationIds.push(rsvFail.reservationId);
      const failWaits: Promise<unknown>[] = [];
      const failOutcome = await services.execution.executeChatCompletion({
        requestId: failReqId,
        requestStartMs: Date.now(),
        clientId: keyData.id,
        req: { model: `${runTag}-free`, stream: true, includeUsage: false, messages: [{ role: 'user', content: 'pf' }] },
        ctx: { waitUntil: (p: Promise<unknown>) => failWaits.push(p) },
        writeBudget: services.writeBudget,
        reservation: rsvFail,
        trackedDb,
        heartbeatIntervalMs: 250,
        leaseExtensionMs: 1200,
        heartbeatTimeoutMs: 2000,
        heartbeatMaxConsecutiveFailures: 2,
      });
      assert(failOutcome.mode === 'stream', 'Expected stream before outage injection');
      remoteD1.faultPattern = /RETURNING heartbeats_writes/;
      const failText = await new Response(failOutcome.stream).text();
      remoteD1.faultPattern = null;
      await Promise.all(failWaits);
      assert(stallCancelled && failText.includes('write-budget lease lost'), 'Prolonged outage did not cancel SSE');

      // Pattern 5: Temporary D1 failure on Reserve (fail-closed 503), Reconcile failure -> Recovery catches it
      remoteD1.faultPattern = /d1_write_budget_daily/;
      let reserveFailedClosed = false;
      try {
        await services.writeBudget.beginGatewayReservation({
          requestId: `${runTag}_d1down`,
          isStreaming: false,
          maxAttempts: 1,
          overallTimeoutMs: 10_000,
          streamMaxDurationMs: 20_000,
          trackedDb,
        });
      } catch {
        reserveFailedClosed = true;
      }
      remoteD1.faultPattern = null;
      assert(reserveFailedClosed, 'Reserve did not fail closed on D1 unavailability');

      const recFailRsv = await services.writeBudget.beginGatewayReservation({
        requestId: `${runTag}_recfail`,
        isStreaming: false,
        maxAttempts: 1,
        overallTimeoutMs: 1_000,
        streamMaxDurationMs: 20_000,
        trackedDb,
      });
      createdReservationIds.push(recFailRsv.reservationId);
      remoteD1.faultPattern = /status = 'reconciled'/;
      const recResFalse = await services.writeBudget.reconcile(recFailRsv, trackedDb);
      remoteD1.faultPattern = null;
      assert(recResFalse === false, 'Reconcile should return false on DB fault');
      // Still active in remote DB -> recovery fails once then succeeds cleanly!
      remoteD1.faultPattern = /status = 'recovered'/;
      const recovOnFault = await services.writeBudget.recoverExpiredReservations(recFailRsv.expiresAt + 1000, 10);
      remoteD1.faultPattern = null;
      assert(recovOnFault.recoveredCount === 0, 'Recovery should not mark recovered when D1 fails');
      const recovClean = await services.writeBudget.recoverExpiredReservations(recFailRsv.expiresAt + 1000, 10);
      assert(recovClean.recoveredCount === 1, 'Recovery retry after D1 restoration failed');

      console.log('=== 5. REAL D1 PATTERNS, SSE & FAILURE HANDLING VERIFIED ===', JSON.stringify({
        partCTelemetry,
        startupBlocked,
        prolongedHeartbeatCancelled: stallCancelled,
        reserveFailedClosed,
        reconcileFaultRecoveredAfterRestore: recovClean.recoveredCount === 1,
        simulationNotice:
          'Part B ran live on Cloudflare Edge Worker relaynest-staging + real relaynest-db-staging. Part C ran compiled backend services in GitHub Actions against real remote relaynest-db-staging via D1 HTTP API with mocked upstream fetch responses (simulated crash via un-reconciled lease expiry, not an edge SIGKILL).',
      }));
    } finally {
      globalThis.fetch = origFetch;
    }

    console.log('=== 6. CUMULATIVE REMOTE D1 METRICS (CI SESSION) ===', JSON.stringify(remoteD1.metrics));
  } finally {
    // Strictly non-destructive cleanup of probe objects/rows created during this staging verification run
    await safeAdminReq('/admin/v1/settings', {
      method: 'PATCH',
      body: {
        updates: {
          'security.d1_write_guard_enabled': origGuard,
          'plan.d1': origPlanD1,
          'admin.default_rate_limit_per_min': origAdminLimit,
          'gateway.default_rate_limit_per_min': origGwLimit,
        },
      },
    }).catch(() => {});

    for (const id of createdModelIds) await safeAdminReq(`/admin/v1/models/${id}`, { method: 'DELETE' }).catch(() => {});
    for (const id of createdGroupIds) await safeAdminReq(`/admin/v1/groups/${id}`, { method: 'DELETE' }).catch(() => {});
    for (const id of createdProviderIds) await safeAdminReq(`/admin/v1/providers/${id}`, { method: 'DELETE' }).catch(() => {});
    for (const id of createdKeyIds) await safeAdminReq(`/admin/v1/keys/${id}`, { method: 'DELETE' }).catch(() => {});
    await remoteD1.prepare("DELETE FROM gateway_clients WHERE label LIKE 'stg_probe_%'").run().catch(() => {});

    for (const rid of createdReservationIds) {
      await remoteD1.prepare('DELETE FROM d1_write_reservations WHERE id = ?').bind(rid).run().catch(() => {});
    }
    for (const reqId of createdRequestIds) {
      await remoteD1.prepare('DELETE FROM usage_events WHERE request_id = ?').bind(reqId).run().catch(() => {});
      await remoteD1.prepare('DELETE FROM gateway_requests WHERE id = ?').bind(reqId).run().catch(() => {});
    }
    await remoteD1.prepare("DELETE FROM d1_write_budget_daily WHERE utc_date IN ('2099-12-11', '2099-12-12')").run().catch(() => {});
    if (preExistingTodayDaily === null) {
      await remoteD1.prepare('DELETE FROM d1_write_budget_daily WHERE utc_date = ?').bind(todayUtc).run().catch(() => {});
    } else {
      await remoteD1
        .prepare('UPDATE d1_write_budget_daily SET reserved_writes = ?, observed_writes = ?, estimated_writes = ?, highest_stage_alert = ?, updated_at = ? WHERE utc_date = ?')
        .bind(
          preExistingTodayDaily.reserved_writes,
          preExistingTodayDaily.observed_writes,
          preExistingTodayDaily.estimated_writes,
          preExistingTodayDaily.highest_stage_alert,
          preExistingTodayDaily.updated_at,
          todayUtc,
        )
        .run()
        .catch(() => {});
    }
    await remoteD1.prepare('DELETE FROM usage_events WHERE created_at >= ?').bind(runStartMs).run().catch(() => {});
    await remoteD1.prepare('DELETE FROM gateway_requests WHERE created_at >= ?').bind(runStartMs).run().catch(() => {});
    await remoteD1.prepare('DELETE FROM usage_daily WHERE updated_at >= ?').bind(runStartMs).run().catch(() => {});
    await remoteD1.prepare('DELETE FROM alert_events WHERE created_at >= ?').bind(runStartMs).run().catch(() => {});
    await remoteD1.prepare('DELETE FROM audit_events WHERE created_at >= ?').bind(runStartMs).run().catch(() => {});
  }
}

main().catch((err) => {
  console.error('STAGING_D1_BUDGET_VERIFY_FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
