import { SqliteD1Database } from './d1-sqlite';
import { MemoryKVNamespace } from './kv-memory';
import type { Env } from '../../src/types';
import { sha256Hex } from '../../src/utils/crypto';

export const TEST_ENCRYPTION_KEY_V1 = btoa('0123456789abcdef0123456789abcdef');
export const TEST_ENCRYPTION_KEY_V2 = btoa('fedcba9876543210fedcba9876543210');
export const TEST_ADMIN_TOKEN = 'rna_test_admin_token_000000000000000000000000000';

export interface TestEnvBundle {
  db: SqliteD1Database;
  kv: MemoryKVNamespace;
  env: Env;
  ctx: ExecutionContext;
}

export async function createTestEnv(overrides: Partial<Env> = {}): Promise<TestEnvBundle> {
  const db = new SqliteD1Database(':memory:');
  db.applyMigrations();
  const kv = new MemoryKVNamespace();
  const adminHash = await sha256Hex(TEST_ADMIN_TOKEN);

  const env: Env = {
    DB: db,
    KV: kv,
    CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_V1,
    OWNER_ADMIN_TOKEN_HASH: adminHash,
    ENVIRONMENT: 'test',
    PUBLIC_BASE_URL: 'https://relaynest-test.example.workers.dev',
    ...overrides,
  };

  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx: ExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise);
    },
    passThroughOnException() {
      // no-op
    },
    props: {},
  } as ExecutionContext;

  return { db, kv, env, ctx };
}
