/// <reference path="../../node_modules/@cloudflare/vitest-pool-workers/types/cloudflare-test.d.ts" />
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/types';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}

/**
 * Workerd runtime tests executed via @cloudflare/vitest-pool-workers on Linux CI.
 * Verifies real Miniflare/workerd D1 migrations (0001-0003), UPDATE RETURNING,
 * batch() atomicity, foreign keys, KV read/write, RATE_LIMITER, Web Crypto AES-256-GCM, and Worker fetch.
 */
describe('Cloudflare Workers (workerd) Runtime Verification', () => {
  it('applies D1 migrations 0001-0003 and verifies UPDATE RETURNING, FK, batch atomicity, KV, and RATE_LIMITER inside workerd', async () => {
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
});
