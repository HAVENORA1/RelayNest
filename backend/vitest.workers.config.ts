import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineWorkersConfig(async () => {
  const migrationsPath = path.join(dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      globals: true,
      include: ['tests/workers/**/*.test.ts'],
      poolOptions: {
        workers: {
          wrangler: { configPath: './wrangler.toml' },
          miniflare: {
            ratelimits: {
              RATE_LIMITER: {
                simple: { limit: 2, period: 60 },
              },
            },
            bindings: {
              TEST_MIGRATIONS: migrations,
              ENVIRONMENT: 'test',
              OWNER_ADMIN_TOKEN_HASH:
                '30b1f2b09b3208e832932fbd75a0782ce6db01ac1b200cfa7d6f65a24a7a0f0a',
              CREDENTIAL_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
            },
          },
        },
      },
    },
  };
});
