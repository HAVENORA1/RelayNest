import {
  computeCanonicalKvMetadataSha256,
  createCloudflareKvAdapter,
  createFetchHttpTransport,
  createWranglerD1Executor,
  DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS,
  evaluateKvExpirationPreflight,
  EXPECTED_STAGING_KV_ID,
  getNodeProcess,
  PacedAdminClient,
  recoverIncompleteRun,
  redactSecrets,
  runJobBPostDeploySmokeCheck,
} from './common.js';
import { runJobCAdminTests } from './job-c-admin.js';
import {
  runJobDProviderTests,
  type DisposableProviderConfig,
  type DisposableProviderName,
} from './job-d-provider.js';
import { runJobED1BudgetTests } from './job-e-d1-budget.js';
import {
  evaluateEncryptionKeyLifecycle,
  type ExistingEncryptionKeyPolicy,
} from './safety.js';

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

async function writeEvidenceFile(pathStr: string, payload: unknown): Promise<void> {
  const modName = 'node:fs/promises';
  const fs = (await import(modName)) as {
    writeFile(file: string, data: string, encoding: 'utf8'): Promise<void>;
  };
  await fs.writeFile(pathStr, JSON.stringify(payload, null, 2), 'utf8');
}

async function main(): Promise<void> {
  const proc = getNodeProcess();
  const job = requireEnv('STAGING_HARNESS_JOB');
  const accountId = requireEnv('CLOUDFLARE_ACCOUNT_ID');
  const apiToken = requireEnv('CLOUDFLARE_API_TOKEN');
  const databaseName = proc.env.EXPECTED_D1_NAME?.trim() || 'relaynest-db-staging';

  const secretsToMask = [
    proc.env.EPHEM_ADMIN ?? '',
    apiToken,
    proc.env.STAGING_CREDENTIAL_ENCRYPTION_KEY ?? '',
    proc.env.DISPOSABLE_OPENROUTER_KEY ?? '',
    proc.env.DISPOSABLE_GROQ_KEY ?? '',
    proc.env.DISPOSABLE_GEMINI_KEY ?? '',
    proc.env.DISPOSABLE_CEREBRAS_KEY ?? '',
  ];

  try {
    if (job === 'key-gate') {
      const preflightCredentialsCount = Number(requireEnv('PREFLIGHT_CREDENTIALS_COUNT'));
      const liveCredentialsCount = Number(requireEnv('LIVE_CREDENTIALS_COUNT'));
      const liveEncryptionKeyPresent = requireEnv('LIVE_ENCRYPTION_KEY_PRESENT') === 'true';
      const existingKeyPolicy = requireEnv('EXISTING_KEY_POLICY') as ExistingEncryptionKeyPolicy;
      const writeFreezeConfirmed = proc.env.CONFIRM_STAGING_WRITE_FREEZE === 'YES_STAGING_EXCLUSIVE_FREEZE';
      const isolatedDatabaseConfirmed =
        proc.env.ISOLATED_DATABASE_VERIFIED === 'true';
      const decision = evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount,
        liveCredentialsCount,
        liveEncryptionKeyPresent,
        existingKeyPolicy,
        writeFreezeConfirmed,
        isolatedDatabaseConfirmed,
        dedicatedKeyBase64: proc.env.STAGING_CREDENTIAL_ENCRYPTION_KEY,
      });
      console.log(JSON.stringify(decision));
      return;
    }

    if (job === 'kv-preflight') {
      const kvNamespaceId = proc.env.EXPECTED_KV_ID?.trim() || EXPECTED_STAGING_KV_ID;
      const kv = createCloudflareKvAdapter({
        accountId,
        kvNamespaceId,
        apiToken,
      });
      const key = proc.env.KV_PREFLIGHT_KEY?.trim() || 'models:public:v1';
      const maxJobDurationSeconds = proc.env.KV_MAX_JOB_DURATION_SECONDS
        ? Number(proc.env.KV_MAX_JOB_DURATION_SECONDS)
        : DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS;
      const snap = await kv.getSnapshot(key);
      const decision = evaluateKvExpirationPreflight({
        key,
        exists: snap.exists,
        expiration: snap.expiration,
        maxJobDurationSeconds,
      });
      const metadataSha256 = snap.exists ? await computeCanonicalKvMetadataSha256(snap.metadata) : null;
      console.log(
        JSON.stringify({
          key: decision.key,
          exists: decision.exists,
          valueSha256: snap.valueSha256,
          metadataSha256,
          expiration: decision.expiration,
          nowSec: decision.nowSec,
          remainingSeconds: decision.remainingSeconds,
          minRequiredSeconds: decision.minRequiredSeconds,
          sufficient: decision.sufficient,
          reason: decision.reason,
        }),
      );
      if (!decision.sufficient) {
        throw new Error(
          `KV_EXPIRATION_PREFLIGHT_FAILED: Pre-existing KV key "${key}" failed pipeline TTL preflight (${decision.reason}; remaining=${String(decision.remainingSeconds)}s < minRequired=${decision.minRequiredSeconds}s); aborting before any staging mutation.`,
        );
      }
      return;
    }

    const stagingUrl = requireEnv('STAGING_URL');
    const adminToken = requireEnv('EPHEM_ADMIN');

    const d1 = createWranglerD1Executor({
      databaseName,
      accountId,
      apiToken,
      cwd: proc.env.RUNTIME_BACKEND_DIR?.trim() || proc.cwd(),
    });

    if (job === 'job-b-smoke') {
      const res = await runJobBPostDeploySmokeCheck({
        baseUrl: stagingUrl,
        adminToken,
        d1,
      });
      console.log(JSON.stringify({ job: 'job-b-smoke', status: 'PASS', ...res }));
      return;
    }

    const client = new PacedAdminClient({
      baseUrl: stagingUrl,
      adminToken,
      transport: createFetchHttpTransport(),
      minIntervalMs: 2600,
      maxRetries: 3,
      baseBackoffMs: 2500,
      maxRetryDelayMs: 65_000,
      knownSecrets: secretsToMask,
    });

    const kvNamespaceId = proc.env.EXPECTED_KV_ID?.trim() || EXPECTED_STAGING_KV_ID;
    const kv = createCloudflareKvAdapter({
      accountId,
      kvNamespaceId,
      apiToken,
    });

    if (job === 'c') {
      const res = await runJobCAdminTests(client, d1, {
        enableAnalyticsRefreshTest: proc.env.ENABLE_ANALYTICS_REFRESH_TEST === 'true',
        kv,
      });
      console.log(JSON.stringify({ job: 'c', status: 'PASS', ...res }));
    } else if (job === 'd') {
      const mockBaseUrl = requireEnv('MOCK_BASE_URL');
      const enableKeys = proc.env.ENABLE_DISPOSABLE_KEYS === 'true';
      const res = await runJobDProviderTests(client, d1, {
        mockBaseUrl,
        disposableKeys: enableKeys ? readDisposableKeys() : undefined,
        kv,
      });
      console.log(JSON.stringify({ job: 'd', status: 'PASS', ...res }));
    } else if (job === 'e') {
      const mockBaseUrl = requireEnv('MOCK_BASE_URL');
      const isolatedStagingConfirmed = proc.env.ISOLATED_STAGING_CONFIRMED === 'true';
      const res = await runJobED1BudgetTests(client, d1, {
        mockBaseUrl,
        isolatedStagingConfirmed,
        kv,
      });
      console.log(JSON.stringify({ job: 'e', status: 'PASS', ...res }));
    } else if (job === 'recover') {
      const targetRunId = requireEnv('RECOVERY_RUN_ID');
      const ownerAuthorized =
        proc.env.OWNER_AUTHORIZED_RECOVERY === 'CONFIRM_RECOVERY_CLEANUP_ONLY';
      const evidencePath = requireEnv('RECOVERY_EVIDENCE_PATH');
      const res = await recoverIncompleteRun(client, d1, {
        targetRunId,
        ownerAuthorized,
        kv,
        preserveEvidence: async (bundle) => {
          await writeEvidenceFile(evidencePath, bundle);
        },
      });
      console.log(JSON.stringify({ job: 'recover', status: 'PASS', ...res }));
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
