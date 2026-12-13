import { describe, expect, it } from 'vitest';
import { SqliteD1Database } from './helpers/d1-sqlite';

describe('D1 Migrations & Constraints', () => {
  it('applies 0001_init.sql and 0002_seed_defaults.sql cleanly and is idempotent on re-run of seeds', async () => {
    const db = new SqliteD1Database(':memory:');
    db.applyMigrations();

    const tablesRes = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all<{ name: string }>();
    const names = tablesRes.results.map((r) => r.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'providers',
        'credentials',
        'fallback_groups',
        'models',
        'gateway_clients',
        'routing_policies',
        'rotation_state',
        'usage_events',
        'usage_daily',
        'gateway_requests',
        'quota_snapshots',
        'hosting_metrics',
        'alert_events',
        'audit_events',
        'rate_limit_windows',
        'settings',
        'd1_write_budget_daily',
        'd1_write_reservations',
        'accounts',
        'model_account_eligibility',
      ]),
    );

    const policy = await db
      .prepare('SELECT * FROM routing_policies WHERE is_active = 1')
      .first<Record<string, unknown>>();
    expect(policy).not.toBeNull();
    expect(policy?.request_timeout_ms).toBe(60000);
    expect(policy?.free_only).toBe(1);
    expect(policy?.max_per_provider_attempts).toBe(1);

    const platformReq = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'platform.max_request_duration_ms'")
      .first<{ value_json: string }>();
    expect(JSON.parse(platformReq!.value_json)).toMatchObject({ verified: false, value: 120000 });

    // Re-running idempotent seed SQL succeeds without overwriting customized values
    await db
      .prepare("UPDATE settings SET value_json = '120' WHERE key = 'gateway.default_rate_limit_per_min'")
      .run();
    const fs = await import('node:fs');
    const path = await import('node:path');
    const seedSql = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations/0002_seed_defaults.sql'),
      'utf8',
    );
    await db.exec(seedSql);

    const updatedSetting = await db
      .prepare("SELECT value_json FROM settings WHERE key = 'gateway.default_rate_limit_per_min'")
      .first<{ value_json: string }>();
    expect(updatedSetting?.value_json).toBe('120');
  });

  it('enforces CHECK and UNIQUE constraints across providers, models, routing_policies, and gateway_clients', async () => {
    const db = new SqliteD1Database(':memory:');
    db.applyMigrations();

    await expect(
      db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, timeout_ms, created_at, updated_at)
           VALUES ('p1', 'bad', 'https://api.example.com', 'openai_compatible', 'bearer', 120001, 1, 1)`,
        )
        .run(),
    ).rejects.toThrow();

    await expect(
      db
        .prepare(
          `INSERT INTO gateway_clients (id, label, key_hash, key_prefix, key_last4, rate_limit_per_min, created_at)
           VALUES ('k1', 'zero', 'h1', 'rn_1234', '5678', 0, 1)`,
        )
        .run(),
    ).rejects.toThrow();

    await expect(
      db
        .prepare(
          `INSERT INTO routing_policies (id, selection_strategy, max_total_attempts, request_timeout_ms, updated_at)
           VALUES ('other', 'priority', 6, 60000, 1)`,
        )
        .run(),
    ).rejects.toThrow();

    await db
      .prepare(
        `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, created_at, updated_at)
         VALUES ('p1', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai_compatible', 'bearer', 1, 1)`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO fallback_groups (id, public_id, display_name, created_at, updated_at)
         VALUES ('g1', 'fast-free', 'Fast Free', 1, 1)`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, created_at, updated_at)
         VALUES ('m1', 'p1', 'g1', 'llama-3.3', 'Llama 3.3', 1, 1)`,
      )
      .run();

    // Composite uniqueness (group_id, provider_id, upstream_model_id)
    await expect(
      db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, created_at, updated_at)
           VALUES ('m2', 'p1', 'g1', 'llama-3.3', 'Llama 3.3 dup', 1, 1)`,
        )
        .run(),
    ).rejects.toThrow();
  });
});
