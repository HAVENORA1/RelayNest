import {
  createFetchHttpTransport,
  createWranglerD1Executor,
  getNodeProcess,
  PacedAdminClient,
  redactSecrets,
} from './common.js';
import { runJobCAdminTests } from './job-c-admin.js';
import {
  runJobDProviderTests,
  type DisposableProviderConfig,
  type DisposableProviderName,
} from './job-d-provider.js';
import { runJobED1BudgetTests } from './job-e-d1-budget.js';

function requireEnv(name: string): string {
  const val = getNodeProcess().env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function readDisposableKeys(): Partial<Record<DisposableProviderName, DisposableProviderConfig>> {
  const env = getNodeProcess().env;
  const out: Partial<Record<DisposableProviderName, DisposableProviderConfig>> = {};
  const map: Record<DisposableProviderName, string> = {
    openrouter: 'DISPOSABLE_OPENROUTER_KEY',
    groq: 'DISPOSABLE_GROQ_KEY',
    gemini: 'DISPOSABLE_GEMINI_KEY',
    cerebras: 'DISPOSABLE_CEREBRAS_KEY',
  };
  for (const [provider, envVar] of Object.entries(map) as Array<[DisposableProviderName, string]>) {
    const val = env[envVar]?.trim();
    if (val) out[provider] = { apiKey: val };
  }
  return out;
}

async function main(): Promise<void> {
  const proc = getNodeProcess();
  const job = requireEnv('STAGING_HARNESS_JOB');
  const stagingUrl = requireEnv('STAGING_URL');
  const adminToken = requireEnv('EPHEM_ADMIN');
  const accountId = requireEnv('CLOUDFLARE_ACCOUNT_ID');
  const apiToken = requireEnv('CLOUDFLARE_API_TOKEN');
  const databaseName = proc.env.EXPECTED_D1_NAME?.trim() || 'relaynest-db-staging';

  const secretsToMask = [
    adminToken,
    apiToken,
    proc.env.DISPOSABLE_OPENROUTER_KEY ?? '',
    proc.env.DISPOSABLE_GROQ_KEY ?? '',
    proc.env.DISPOSABLE_GEMINI_KEY ?? '',
    proc.env.DISPOSABLE_CEREBRAS_KEY ?? '',
  ];

  const client = new PacedAdminClient({
    baseUrl: stagingUrl,
    adminToken,
    transport: createFetchHttpTransport(),
    minIntervalMs: 2200,
    knownSecrets: secretsToMask,
  });

  const d1 = createWranglerD1Executor({
    databaseName,
    accountId,
    apiToken,
    cwd: proc.env.RUNTIME_BACKEND_DIR?.trim() || proc.cwd(),
  });

  try {
    if (job === 'c') {
      const res = await runJobCAdminTests(client, d1, {
        enableAnalyticsRefreshTest: proc.env.ENABLE_ANALYTICS_REFRESH_TEST === 'true',
      });
      console.log(JSON.stringify({ job: 'c', status: 'PASS', ...res }));
    } else if (job === 'd') {
      const mockBaseUrl = requireEnv('MOCK_BASE_URL');
      const enableKeys = proc.env.ENABLE_DISPOSABLE_KEYS === 'true';
      const res = await runJobDProviderTests(client, d1, {
        mockBaseUrl,
        disposableKeys: enableKeys ? readDisposableKeys() : undefined,
      });
      console.log(JSON.stringify({ job: 'd', status: 'PASS', ...res }));
    } else if (job === 'e') {
      const mockBaseUrl = requireEnv('MOCK_BASE_URL');
      const res = await runJobED1BudgetTests(client, d1, { mockBaseUrl });
      console.log(JSON.stringify({ job: 'e', status: 'PASS', ...res }));
    } else {
      throw new Error(`Unsupported STAGING_HARNESS_JOB: "${job}"`);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.stack ?? err.message : String(err);
    console.error(redactSecrets(rawMsg, secretsToMask));
    proc.exitCode = 1;
  }
}

void main();
