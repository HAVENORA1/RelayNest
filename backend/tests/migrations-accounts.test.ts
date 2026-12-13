import { describe, expect, it } from 'vitest';
import { EncryptionService } from '../src/services/encryption.service';
import type { Env } from '../src/types';
import { SqliteD1Database } from './helpers/d1-sqlite';
import { TEST_ENCRYPTION_KEY_V1 } from './helpers/test-env';

function makeEncryptionEnv(db: D1Database): Env {
  return {
    DB: db,
    CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_V1,
    OWNER_ADMIN_TOKEN_HASH: '0'.repeat(64),
    ENVIRONMENT: 'test',
  };
}

describe('Migration 0005 — Account Architecture & Legacy Isolation (Stage 1 / Gate 1)', () => {
  it('passes fresh 0001..0005 migration with accounts, triggers, FK locks, routing range 1..5, and 0004 tables preserved', async () => {
    const db = new SqliteD1Database(':memory:');
    const applied = db.applyMigrations();
    expect(applied).toEqual([
      '0001_init.sql',
      '0002_seed_defaults.sql',
      '0003_circuit_window.sql',
      '0004_d1_write_budget.sql',
      '0005_accounts.sql',
    ]);

    // Rerun is a no-op under D1 one-time migration ledger guarantees
    expect(db.applyMigrations()).toEqual([]);

    const fkCheck = await db.prepare('PRAGMA foreign_key_check').all();
    expect(fkCheck.results).toEqual([]);

    const schemaVer = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'backup.schema_version'")
      .first<{ value_json: string }>();
    expect(schemaVer?.value_json).toBe('2');

    // max_per_provider_attempts: default 1, accepts 1..5, rejects 0 and 6
    const policy = await db
      .prepare('SELECT max_per_provider_attempts FROM routing_policies WHERE is_active = 1')
      .first<{ max_per_provider_attempts: number }>();
    expect(policy?.max_per_provider_attempts).toBe(1);

    await expect(
      db
        .prepare("UPDATE routing_policies SET max_per_provider_attempts = 5 WHERE id = 'default'")
        .run(),
    ).resolves.toBeDefined();

    await expect(
      db
        .prepare("UPDATE routing_policies SET max_per_provider_attempts = 6 WHERE id = 'default'")
        .run(),
    ).rejects.toThrow();

    await expect(
      db
        .prepare("UPDATE routing_policies SET max_per_provider_attempts = 0 WHERE id = 'default'")
        .run(),
    ).rejects.toThrow();

    // Verify 0004 D1 write-budget tables remain intact
    await db
      .prepare(
        "INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at) VALUES ('2026-12-13', 10, 20, 20, 0, 1)",
      )
      .run();
    const budgetRow = await db
      .prepare("SELECT * FROM d1_write_budget_daily WHERE utc_date = '2026-12-13'")
      .first<{ observed_writes: number }>();
    expect(budgetRow?.observed_writes).toBe(20);
  });

  it('upgrades populated 0001..0004 DB 1:1 without merging credentials, breaking AES-256-GCM decryption, or fabricating usage attribution', async () => {
    const db = new SqliteD1Database(':memory:');
    const preApplied = db.applyMigrations(undefined, { maxFile: '0004_d1_write_budget.sql' });
    expect(preApplied).toEqual([
      '0001_init.sql',
      '0002_seed_defaults.sql',
      '0003_circuit_window.sql',
      '0004_d1_write_budget.sql',
    ]);

    const enc = new EncryptionService(makeEncryptionEnv(db));
    const t0 = 1_765_500_000_000;

    await db.batch([
      db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, timeout_ms, fallback_enabled, created_at, updated_at)
           VALUES
             ('prov_1', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai_compatible', 'bearer', 10, 30000, 1, ?, ?),
             ('prov_2', 'Groq', 'https://api.groq.com/openai/v1', 'openai_compatible', 'bearer', 20, 30000, 1, ?, ?)`,
        )
        .bind(t0, t0, t0, t0),
      db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, enabled, created_at, updated_at)
           VALUES ('grp_1', 'fast-free', 'Fast Free', 1, ?, ?)`,
        )
        .bind(t0, t0),
      db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, created_at, updated_at)
           VALUES ('mod_1', 'prov_1', 'grp_1', 'meta/llama-free', 'Llama Free', 'free', 1, ?, ?)`,
        )
        .bind(t0, t0),
    ]);

    const ct1 = await enc.encryptCredential('sk-or-secret-one', 'prov_1', 'crd_1');
    const ct2 = await enc.encryptCredential('sk-or-secret-two', 'prov_1', 'crd_2');
    const ct3 = await enc.encryptCredential('gsk_secret_three', 'prov_2', 'crd_3');

    // Note crd_1 and crd_2 deliberately share the exact same label under prov_1!
    await db.batch([
      db
        .prepare(
          `INSERT INTO credentials (id, provider_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, cooldown_until, consecutive_failures, last_used_at, last_error_code, last_tested_at, created_at, updated_at)
           VALUES
             ('crd_1', 'prov_1', 'Shared Key Label', ?, ?, ?, 1, 'healthy', NULL, 0, ?, NULL, ?, ?, ?),
             ('crd_2', 'prov_1', 'Shared Key Label', ?, ?, ?, 0, 'cooldown', ?, 2, ?, 'rate_limited', ?, ?, ?),
             ('crd_3', 'prov_2', 'Primary Key', ?, ?, ?, 1, 'healthy', NULL, 0, NULL, NULL, NULL, ?, ?)`,
        )
        .bind(
          ct1.ciphertext,
          ct1.keyVersion,
          ct1.fingerprint,
          t0 - 5000,
          t0 - 1000,
          t0 - 10000,
          t0 - 1000,
          ct2.ciphertext,
          ct2.keyVersion,
          ct2.fingerprint,
          t0 + 60000,
          t0 - 2000,
          t0 - 500,
          t0 - 5000,
          t0 - 500,
          ct3.ciphertext,
          ct3.keyVersion,
          ct3.fingerprint,
          t0,
          t0,
        ),
      db
        .prepare(
          `INSERT INTO usage_events (id, request_id, attempt_no, client_id, provider_id, credential_id, model_group_public_id, model_upstream_id, status, http_status, input_tokens, output_tokens, total_tokens, token_source, duration_ms, created_at)
           VALUES ('usg_hist_1', 'req_hist_1', 1, 'c_1', 'prov_1', 'crd_1', 'fast-free', 'meta/llama-free', 'success', 200, 10, 20, 30, 'provider_reported', 120, ?)`,
        )
        .bind(t0 - 3000),
      db
        .prepare(
          `INSERT INTO usage_daily (date, provider_id, credential_id, attempts_count, success_count, failure_count, provider_rate_limit_count, provider_input_tokens, provider_output_tokens, provider_total_tokens, estimated_input_tokens, estimated_output_tokens, estimated_total_tokens, updated_at)
           VALUES ('2026-12-10', 'prov_1', 'crd_1', 4, 4, 0, 0, 40, 80, 120, 0, 0, 0, ?)`,
        )
        .bind(t0 - 3000),
      db
        .prepare(
          `INSERT INTO quota_snapshots (id, provider_id, credential_id, metric, period, limit_value, remaining_value, reset_at, source, observed_at)
           VALUES ('q_hist_1', 'prov_1', 'crd_1', 'requests', 'day', 1000, 995, ?, 'provider_header', ?)`,
        )
        .bind(t0 + 86400000, t0 - 3000),
      db
        .prepare(
          `INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
           VALUES ('2026-12-10', 0, 42, 42, 0, ?)`,
        )
        .bind(t0),
    ]);

    // Customize routing policy prior to 0005 upgrade to confirm values survive
    await db
      .prepare("UPDATE routing_policies SET max_total_attempts = 4, selection_strategy = 'round_robin' WHERE id = 'default'")
      .run();

    // Run 0005_accounts.sql upgrade
    const upgraded = db.applyMigrations();
    expect(upgraded).toEqual(['0005_accounts.sql']);

    const fkCheck = await db.prepare('PRAGMA foreign_key_check').all();
    expect(fkCheck.results).toEqual([]);

    // 1. Every old credential maps 1:1 to its own isolated legacy account (never merged)
    const accountsRes = await db
      .prepare('SELECT id, provider_id, label FROM accounts ORDER BY provider_id ASC, created_at ASC, id ASC')
      .all<{ id: string; provider_id: string; label: string }>();
    expect(accountsRes.results).toHaveLength(3);
    expect(accountsRes.results).toEqual([
      { id: 'acct_leg_crd_1', provider_id: 'prov_1', label: 'Legacy account 1 (Shared Key Label)' },
      { id: 'acct_leg_crd_2', provider_id: 'prov_1', label: 'Legacy account 2 (Shared Key Label)' },
      { id: 'acct_leg_crd_3', provider_id: 'prov_2', label: 'Legacy account 1 (Primary Key)' },
    ]);

    const credsRes = await db
      .prepare('SELECT id, provider_id, account_id, encrypted_secret, enabled, health_status, consecutive_failures FROM credentials ORDER BY id')
      .all<{
        id: string;
        provider_id: string;
        account_id: string;
        encrypted_secret: string;
        enabled: number;
        health_status: string;
        consecutive_failures: number;
      }>();
    expect(credsRes.results.map((c) => [c.id, c.account_id])).toEqual([
      ['crd_1', 'acct_leg_crd_1'],
      ['crd_2', 'acct_leg_crd_2'],
      ['crd_3', 'acct_leg_crd_3'],
    ]);
    expect(credsRes.results[1]).toMatchObject({ enabled: 0, health_status: 'cooldown', consecutive_failures: 2 });

    // 2. Existing encrypted secrets decrypt identically before and after same-provider reassignment
    expect(await enc.decryptCredential(credsRes.results[0]!.encrypted_secret, 'prov_1', 'crd_1')).toBe('sk-or-secret-one');
    expect(await enc.decryptCredential(credsRes.results[1]!.encrypted_secret, 'prov_1', 'crd_2')).toBe('sk-or-secret-two');
    expect(await enc.decryptCredential(credsRes.results[2]!.encrypted_secret, 'prov_2', 'crd_3')).toBe('gsk_secret_three');

    // Reassign crd_1 to sibling prov_1 account acct_leg_crd_2 -> stays decryptable!
    await db
      .prepare("UPDATE credentials SET account_id = 'acct_leg_crd_2' WHERE id = 'crd_1'")
      .run();
    const reassignedCred = await db
      .prepare("SELECT encrypted_secret FROM credentials WHERE id = 'crd_1'")
      .first<{ encrypted_secret: string }>();
    expect(await enc.decryptCredential(reassignedCred!.encrypted_secret, 'prov_1', 'crd_1')).toBe('sk-or-secret-one');

    // Reassign back to acct_leg_crd_1
    await db
      .prepare("UPDATE credentials SET account_id = 'acct_leg_crd_1' WHERE id = 'crd_1'")
      .run();

    // 3. Cross-provider composite FK rejection & ON DELETE RESTRICT rejection
    await expect(
      db.prepare("UPDATE credentials SET account_id = 'acct_leg_crd_3' WHERE id = 'crd_1'").run(),
    ).rejects.toThrow(/FOREIGN KEY/i);

    await expect(
      db.prepare("DELETE FROM accounts WHERE id = 'acct_leg_crd_1'").run(),
    ).rejects.toThrow(/FOREIGN KEY/i);

    // 4. Historical records remain intact without fabricated account attribution
    const histUsage = await db
      .prepare("SELECT account_id, total_tokens FROM usage_events WHERE id = 'usg_hist_1'")
      .first<{ account_id: string | null; total_tokens: number }>();
    expect(histUsage).toEqual({ account_id: null, total_tokens: 30 });

    const histDaily = await db
      .prepare("SELECT account_id, account_bucket, attempts_count, provider_total_tokens FROM usage_daily WHERE date = '2026-12-10'")
      .first<{ account_id: string | null; account_bucket: string; attempts_count: number; provider_total_tokens: number }>();
    expect(histDaily).toEqual({
      account_id: null,
      account_bucket: '__legacy_unknown__',
      attempts_count: 4,
      provider_total_tokens: 120,
    });

    const histQuota = await db
      .prepare("SELECT account_id, limit_value, remaining_value FROM quota_snapshots WHERE id = 'q_hist_1'")
      .first<{ account_id: string | null; limit_value: number; remaining_value: number }>();
    expect(histQuota).toEqual({ account_id: null, limit_value: 1000, remaining_value: 995 });

    // Customized routing policy preserved + max_per_provider_attempts stays default 1
    const upgradedPolicy = await db
      .prepare("SELECT max_total_attempts, max_per_provider_attempts, selection_strategy FROM routing_policies WHERE id = 'default'")
      .first<{ max_total_attempts: number; max_per_provider_attempts: number; selection_strategy: string }>();
    expect(upgradedPolicy).toEqual({
      max_total_attempts: 4,
      max_per_provider_attempts: 1,
      selection_strategy: 'round_robin',
    });

    // Existing 0004 budget row preserved
    const budget = await db
      .prepare("SELECT observed_writes FROM d1_write_budget_daily WHERE utc_date = '2026-12-10'")
      .first<{ observed_writes: number }>();
    expect(budget?.observed_writes).toBe(42);
  });

  it('enforces model_account_eligibility triggers and atomic rollback on account/provider deletion', async () => {
    const db = new SqliteD1Database(':memory:');
    db.applyMigrations();
    const t0 = 1_765_600_000_000;

    await db.batch([
      db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, created_at, updated_at)
           VALUES ('p1', 'Prov1', 'https://p1.example.com/v1', 'openai_compatible', 'bearer', ?, ?),
                  ('p2', 'Prov2', 'https://p2.example.com/v1', 'openai_compatible', 'bearer', ?, ?)`,
        )
        .bind(t0, t0, t0, t0),
      db
        .prepare(
          `INSERT INTO accounts (id, provider_id, label, created_at, updated_at)
           VALUES ('a1', 'p1', 'Acct 1', ?, ?),
                  ('a2', 'p1', 'Acct 2', ?, ?),
                  ('a3', 'p2', 'Other Prov Acct', ?, ?)`,
        )
        .bind(t0, t0, t0, t0, t0, t0),
      db
        .prepare(
          `INSERT INTO fallback_groups (id, public_id, display_name, created_at, updated_at)
           VALUES ('g1', 'grp-1', 'Group 1', ?, ?)`,
        )
        .bind(t0, t0),
    ]);

    // 1. Direct INSERT/UPDATE with empty selected_accounts rejected by triggers
    await expect(
      db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, eligibility_mode, created_at, updated_at)
           VALUES ('m_bad', 'p1', 'g1', 'u1', 'Bad', 'selected_accounts', ?, ?)`,
        )
        .bind(t0, t0)
        .run(),
    ).rejects.toThrow(/selected_accounts_empty_eligibility/);

    await db
      .prepare(
        `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, eligibility_mode, created_at, updated_at)
         VALUES ('m1', 'p1', 'g1', 'u1', 'Model 1', 'all_accounts', ?, ?)`,
      )
      .bind(t0, t0)
      .run();

    await expect(
      db.prepare("UPDATE models SET eligibility_mode = 'selected_accounts' WHERE id = 'm1'").run(),
    ).rejects.toThrow(/selected_accounts_empty_eligibility/);

    // 2. Cross-provider model_account_eligibility rejected by trigger
    await expect(
      db
        .prepare('INSERT INTO model_account_eligibility (model_id, account_id, created_at) VALUES (?, ?, ?)')
        .bind('m1', 'a3', t0)
        .run(),
    ).rejects.toThrow(/mae_provider_mismatch/);

    // 3. Atomic trigger-safe selection works
    await db.batch([
      db
        .prepare('INSERT INTO model_account_eligibility (model_id, account_id, created_at) VALUES (?, ?, ?)')
        .bind('m1', 'a1', t0),
      db.prepare("UPDATE models SET eligibility_mode = 'selected_accounts' WHERE id = 'm1'"),
    ]);

    // 4. Deleting the last eligible account aborts via trg_mae_no_empty_del and rolls back batch
    await expect(
      db.batch([
        db.prepare('INSERT OR IGNORE INTO accounts (id, provider_id, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind('a_tmp', 'p1', 'Temp', t0, t0),
        db.prepare("DELETE FROM accounts WHERE id = 'a1'"),
      ]),
    ).rejects.toThrow(/selected_accounts_empty_eligibility/);
    expect(await db.prepare("SELECT id FROM accounts WHERE id = 'a_tmp'").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM accounts WHERE id = 'a1'").first()).not.toBeNull();

    // 5. Deleting in models -> credentials -> accounts -> providers order succeeds even with selected_accounts
    await db.batch([
      db.prepare("DELETE FROM models WHERE provider_id = 'p1'"),
      db.prepare("DELETE FROM credentials WHERE provider_id = 'p1'"),
      db.prepare("DELETE FROM accounts WHERE provider_id = 'p1'"),
      db.prepare("DELETE FROM providers WHERE id = 'p1'"),
    ]);
    expect(await db.prepare("SELECT id FROM providers WHERE id = 'p1'").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM accounts WHERE provider_id = 'p1'").first()).toBeNull();
    expect(await db.prepare("SELECT model_id FROM model_account_eligibility WHERE model_id = 'm1'").first()).toBeNull();
  });
});
