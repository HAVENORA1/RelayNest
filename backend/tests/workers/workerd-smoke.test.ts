/// <reference path="../../node_modules/@cloudflare/vitest-pool-workers/types/cloudflare-test.d.ts" />
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/types';

import { WriteBudgetRepository } from '../../src/repositories/write-budget.repository';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}

/**
 * Workerd runtime tests executed via @cloudflare/vitest-pool-workers on Linux CI.
 * Verifies real Miniflare/workerd D1 migrations (0001-0004), UPDATE RETURNING,
 * batch() atomicity, foreign keys, write-budget guard SQL, KV read/write,
 * RATE_LIMITER, Web Crypto AES-256-GCM, and Worker fetch.
 */
describe('Cloudflare Workers (workerd) Runtime Verification', () => {
  it('applies D1 migrations 0001-0004 and verifies UPDATE RETURNING, FK, batch atomicity, KV, and RATE_LIMITER inside workerd', async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    // Check 0003 migration column `last_failure_at` exists
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('providers')").all<{
      name: string;
    }>();
    expect(cols.results.some((c) => c.name === 'last_failure_at')).toBe(true);

    // Verify INSERT UPSERT + UPDATE RETURNING
    const upserted = await env.DB.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('workerd.test', '42', 1)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
       RETURNING value_json`,
    ).first<{ value_json: string }>();
    expect(upserted?.value_json).toBe('42');

    const updated = await env.DB.prepare(
      "UPDATE settings SET value_json = '99', updated_at = 2 WHERE key = 'workerd.test' RETURNING value_json",
    ).first<{ value_json: string }>();
    expect(updated?.value_json).toBe('99');

    // Verify foreign key enforcement standalone
    await expect(
      env.DB.prepare(
        "INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, created_at, updated_at) VALUES ('m_fk_bad', 'missing_p', 'missing_g', 'u', 'd', 1, 1)",
      ).run(),
    ).rejects.toThrow();

    // Verify D1 batch() atomicity rollback on FK violation
    await expect(
      env.DB.batch([
        env.DB.prepare(
          "INSERT INTO settings (key, value_json, updated_at) VALUES ('workerd.batch_rollback', '1', 1)",
        ),
        env.DB.prepare(
          "INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, created_at, updated_at) VALUES ('m_bad', 'missing_p', 'missing_g', 'u', 'd', 1, 1)",
        ),
      ]),
    ).rejects.toThrow();

    const rolledBack = await env.DB.prepare(
      "SELECT key FROM settings WHERE key = 'workerd.batch_rollback'",
    ).first();
    expect(rolledBack).toBeNull();

    // Verify KV binding read/write
    expect(env.KV).toBeDefined();
    await env.KV!.put('workerd:smoke', 'ok', { expirationTtl: 60 });
    expect(await env.KV!.get('workerd:smoke')).toBe('ok');

    // Verify Miniflare RATE_LIMITER binding allow/deny (limit: 2, period: 60)
    expect(env.RATE_LIMITER).toBeDefined();
    const r1 = await env.RATE_LIMITER!.limit({ key: 'workerd-rl-key' });
    const r2 = await env.RATE_LIMITER!.limit({ key: 'workerd-rl-key' });
    const r3 = await env.RATE_LIMITER!.limit({ key: 'workerd-rl-key' });
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r3.success).toBe(false);
  });

  it('serves /health and authenticates /admin/v1/session inside workerd via SELF.fetch', async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    const healthRes = await SELF.fetch('https://relaynest.test/health');
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      status: string;
      version: string;
      request_id: string;
    };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.version).toBe('0.1.0');
    expect(healthJson.request_id).toBeTruthy();

    const unauthRes = await SELF.fetch('https://relaynest.test/admin/v1/session', {
      headers: {
        authorization: 'Bearer wrong',
      },
    });
    expect(unauthRes.status).toBe(401);

    const adminRes = await SELF.fetch('https://relaynest.test/admin/v1/session', {
      headers: {
        authorization: 'Bearer rna_test_workerd_admin_000000000000',
      },
    });
    expect(adminRes.status).toBe(200);
  });

  it('supports Web Crypto AES-256-GCM inside workerd', async () => {
    const keyBytes = new Uint8Array(32).fill(7);
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode('relaynest-workerd-crypto-check');
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    expect(new TextDecoder().decode(decrypted)).toBe('relaynest-workerd-crypto-check');
  });

  it('verifies migration 0004 write-budget schema, recovery index, atomic reservation, heartbeat, reconciliation, and recovery SQL inside workerd', async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    const tablesRes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('d1_write_budget_daily', 'd1_write_reservations')",
    ).all<{ name: string }>();
    const tableNames = tablesRes.results.map((r) => r.name);
    expect(tableNames).toContain('d1_write_budget_daily');
    expect(tableNames).toContain('d1_write_reservations');

    const idxRes = await env.DB.prepare(
      "SELECT name FROM pragma_index_list('d1_write_reservations')",
    ).all<{ name: string }>();
    expect(idxRes.results.some((r) => r.name === 'idx_d1_write_reservations_recover')).toBe(true);

    // Direct reservation INSERT & CHECK constraint enforcement
    const t0 = 1_765_440_000_000;
    await env.DB.prepare(
      `INSERT INTO d1_write_reservations
       (id, request_id, utc_date, status, reserved_writes, heartbeats_writes, stage_alert_claimed, is_streaming, expires_at, created_at, updated_at)
       VALUES ('rsv_direct_wk', 'req_direct_wk', '2026-12-11', 'active', 12, 0, 0, 0, ?, ?, ?)`,
    )
      .bind(t0 + 60_000, t0, t0)
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO d1_write_reservations
         (id, request_id, utc_date, status, reserved_writes, heartbeats_writes, stage_alert_claimed, is_streaming, expires_at, created_at, updated_at)
         VALUES ('rsv_bad_wk', 'req_bad_wk', '2026-12-11', 'invalid_status', 10, 0, 0, 0, ?, ?, ?)`,
      )
        .bind(t0 + 60_000, t0, t0)
        .run(),
    ).rejects.toThrow();

    const repo = new WriteBudgetRepository(env.DB);
    const utcDate = '2026-12-12';

    // Atomic reservation & concurrent hardStopCap rejection
    const res1 = await repo.reserveAtomic({
      reservationId: 'rsv_wk_1',
      requestId: 'req_wk_1',
      utcDate,
      reserveAmount: 60,
      isStreaming: true,
      expiresAt: t0 + 90_000,
      dailyLimit: 100,
      hardStopCap: 99,
      seedBaselineWrites: 0,
      now: t0,
    });
    expect(res1.accepted).toBe(true);
    expect(res1.daily?.reserved_writes).toBe(60);

    const resOver = await repo.reserveAtomic({
      reservationId: 'rsv_wk_over',
      requestId: 'req_wk_over',
      utcDate,
      reserveAmount: 50,
      isStreaming: false,
      expiresAt: t0 + 90_000,
      dailyLimit: 100,
      hardStopCap: 99,
      seedBaselineWrites: 0,
      now: t0 + 1,
    });
    expect(resOver.accepted).toBe(false);
    expect(resOver.daily?.reserved_writes).toBe(60);

    // Heartbeat UPDATE
    const hb = await repo.heartbeatReservation({
      reservationId: 'rsv_wk_1',
      nextExpiresAt: t0 + 180_000,
      heartbeatPhysicalCost: 2,
      now: t0 + 5_000,
    });
    expect(hb).toEqual({ active: true, heartbeatsWrites: 2 });

    // Reconciliation + duplicate rejection
    const rec1 = await repo.reconcileReservation({
      reservationId: 'rsv_wk_1',
      utcDate,
      reservedAmount: 60,
      observedDelta: 24,
      estimatedDelta: 24,
      now: t0 + 10_000,
    });
    expect(rec1).toBe(true);

    const recDup = await repo.reconcileReservation({
      reservationId: 'rsv_wk_1',
      utcDate,
      reservedAmount: 60,
      observedDelta: 24,
      estimatedDelta: 24,
      now: t0 + 11_000,
    });
    expect(recDup).toBe(false);

    const dailyAfterRec = await repo.getDailyStatus(utcDate);
    expect(dailyAfterRec?.reserved_writes).toBe(0);
    expect(dailyAfterRec?.observed_writes).toBe(24);
    expect(dailyAfterRec?.estimated_writes).toBe(24);

    // Recovery SQL: un-expired reservation ignored, expired recovered once, duplicate rejected, heartbeat sees inactive
    const res2 = await repo.reserveAtomic({
      reservationId: 'rsv_wk_2',
      requestId: 'req_wk_2',
      utcDate,
      reserveAmount: 30,
      isStreaming: true,
      expiresAt: t0 + 50_000,
      dailyLimit: 100,
      hardStopCap: 99,
      seedBaselineWrites: 0,
      now: t0 + 12_000,
    });
    expect(res2.accepted).toBe(true);

    const recovEarly = await repo.recoverSingleReservation({
      reservationId: 'rsv_wk_2',
      utcDate,
      reservedAmount: 30,
      settledPhysicalWrites: 18,
      cutoffNow: t0 + 40_000,
      now: t0 + 40_000,
    });
    expect(recovEarly).toBe(false);

    const recovExpired = await repo.recoverSingleReservation({
      reservationId: 'rsv_wk_2',
      utcDate,
      reservedAmount: 30,
      settledPhysicalWrites: 18,
      cutoffNow: t0 + 55_000,
      now: t0 + 55_000,
    });
    expect(recovExpired).toBe(true);

    const recovDup = await repo.recoverSingleReservation({
      reservationId: 'rsv_wk_2',
      utcDate,
      reservedAmount: 30,
      settledPhysicalWrites: 18,
      cutoffNow: t0 + 56_000,
      now: t0 + 56_000,
    });
    expect(recovDup).toBe(false);

    const hbLost = await repo.heartbeatReservation({
      reservationId: 'rsv_wk_2',
      nextExpiresAt: t0 + 150_000,
      heartbeatPhysicalCost: 2,
      now: t0 + 57_000,
    });
    expect(hbLost.active).toBe(false);

    const finalDaily = await repo.getDailyStatus(utcDate);
    expect(finalDaily?.reserved_writes).toBe(0);
    expect(finalDaily?.observed_writes).toBe(42);
    expect(finalDaily?.estimated_writes).toBe(42);
  });
});
