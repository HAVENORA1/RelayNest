export type ExistingEncryptionKeyPolicy =
  | 'halt_if_existing_key'
  | 'preserve_existing_key'
  | 'align_zero_creds_only';

export interface EncryptionKeyLifecycleInput {
  preflightCredentialsCount: number;
  liveCredentialsCount: number;
  liveEncryptionKeyPresent: boolean;
  existingKeyPolicy: ExistingEncryptionKeyPolicy;
  writeFreezeConfirmed: boolean;
  isolatedDatabaseConfirmed: boolean;
  dedicatedKeyBase64?: string;
}

export interface EncryptionKeyLifecycleDecision {
  action: 'INITIALIZE_ONCE' | 'KEEP_EXISTING_KEY' | 'ALIGN_ZERO_CREDS_ONCE';
  reason: string;
}

export const OWNER_REBOOTSTRAP_INSTRUCTIONS = [
  'Randomizing OWNER_ADMIN_TOKEN_HASH disables any previous staging owner admin token (including prior owner and ephemeral CI tokens).',
  'If OWNER_ADMIN_TOKEN_HASH invalidation fails or you need interactive staging access again, rotate manually:',
  '  TOKEN="rna_$(openssl rand -hex 24)"',
  '  HASH=$(printf "%s" "$TOKEN" | sha256sum | awk "{print \\$1}")',
  '  printf "%s" "$HASH" | pnpm exec wrangler secret put OWNER_ADMIN_TOKEN_HASH --env staging',
].join('\n');

const SAFE_HEX_SHA_RE = /^[0-9a-f]{40}$/;

export function isValidBase64Aes256Key(rawBase64: string | undefined): boolean {
  if (!rawBase64) return false;
  const trimmed = rawBase64.trim();
  if (!trimmed || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) return false;
  try {
    const bin = atob(trimmed);
    return bin.length === 32;
  } catch {
    return false;
  }
}

export function evaluateEncryptionKeyLifecycle(
  input: EncryptionKeyLifecycleInput,
): EncryptionKeyLifecycleDecision {
  if (!input.writeFreezeConfirmed) {
    throw new Error(
      'STOP_NO_WRITE_FREEZE: Staging exclusive write-freeze is not confirmed; cannot safely update CREDENTIAL_ENCRYPTION_KEY.',
    );
  }
  if (!input.isolatedDatabaseConfirmed) {
    throw new Error(
      'STOP_NO_ISOLATED_DB: Isolated staging D1 verification could not be guaranteed; refusing CREDENTIAL_ENCRYPTION_KEY operation.',
    );
  }
  if (
    !Number.isInteger(input.preflightCredentialsCount) ||
    !Number.isInteger(input.liveCredentialsCount) ||
    input.preflightCredentialsCount < 0 ||
    input.liveCredentialsCount < 0
  ) {
    throw new Error('STOP_INVALID_CREDENTIAL_COUNT: Invalid credential count encountered.');
  }
  if (input.preflightCredentialsCount !== input.liveCredentialsCount) {
    throw new Error(
      `CREDENTIAL_RACE_DETECTED: Staging credential count changed between Job A preflight (${input.preflightCredentialsCount}) and Job B recheck (${input.liveCredentialsCount}). Aborting without touching CREDENTIAL_ENCRYPTION_KEY.`,
    );
  }
  if (input.liveCredentialsCount > 0) {
    throw new Error(
      `EXISTING_CREDENTIALS_PRESENT: ${input.liveCredentialsCount} existing credential(s) found in staging D1. Never overwrite or mismatch CREDENTIAL_ENCRYPTION_KEY while encrypted credentials exist.`,
    );
  }

  if (input.liveEncryptionKeyPresent) {
    if (input.existingKeyPolicy === 'halt_if_existing_key') {
      throw new Error(
        'EXISTING_KEY_REQUIRES_DECISION: CREDENTIAL_ENCRYPTION_KEY already exists on staging Worker. Refusing silent overwrite; choose preserve_existing_key (recommended non-destructive compatibility) or explicitly confirm align_zero_creds_only.',
      );
    }
    if (input.existingKeyPolicy === 'preserve_existing_key') {
      return {
        action: 'KEEP_EXISTING_KEY',
        reason:
          'Staging D1 verified 0 credentials and existing CREDENTIAL_ENCRYPTION_KEY will be preserved untouched.',
      };
    }
    if (!isValidBase64Aes256Key(input.dedicatedKeyBase64)) {
      throw new Error(
        'INVALID_STAGING_ENCRYPTION_KEY: STAGING_CREDENTIAL_ENCRYPTION_KEY must decode from base64 to exact 32 bytes (AES-256).',
      );
    }
    return {
      action: 'ALIGN_ZERO_CREDS_ONCE',
      reason:
        'Staging D1 verified 0 credentials under explicit owner align_zero_creds_only compatibility decision.',
    };
  }

  if (!isValidBase64Aes256Key(input.dedicatedKeyBase64)) {
    throw new Error(
      'INVALID_STAGING_ENCRYPTION_KEY: STAGING_CREDENTIAL_ENCRYPTION_KEY is missing or does not decode to 32 bytes.',
    );
  }
  return {
    action: 'INITIALIZE_ONCE',
    reason:
      'Staging D1 has 0 credentials and no existing CREDENTIAL_ENCRYPTION_KEY; initializing once for lifecycle.',
  };
}

export async function invalidateAdminTokenFailClosed(
  secretUpdater: (randomizedHashHex: string) => Promise<void>,
): Promise<{
  status: 'INVALIDATED';
  randomizedHashApplied: true;
  previousOwnerTokenDisabled: true;
}> {
  const bytes = new Uint8Array(32);
  const webCrypto = (
    globalThis as unknown as {
      crypto?: { getRandomValues(arr: Uint8Array): Uint8Array };
    }
  ).crypto;
  if (!webCrypto?.getRandomValues) {
    throw new Error('Web Crypto getRandomValues() is unavailable in this runtime.');
  }
  webCrypto.getRandomValues(bytes);
  const hashHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  try {
    await secretUpdater(hashHex);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ADMIN_TOKEN_INVALIDATION_FAILED: Cloudflare secret update for OWNER_ADMIN_TOKEN_HASH failed (${detail}). Do NOT treat cleanup as succeeded.\n${OWNER_REBOOTSTRAP_INSTRUCTIONS}`,
    );
  }

  return {
    status: 'INVALIDATED',
    randomizedHashApplied: true,
    previousOwnerTokenDisabled: true,
  };
}

export interface HarnessCheckoutChangedEntry {
  status: string;
  srcMode?: string;
  mode: string;
  path: string;
  extraPath?: string;
}

export interface HarnessCheckoutVerifyInput {
  expectedBackendSha: string;
  expectedHarnessSha: string;
  actualBackendSha: string;
  actualHarnessSha: string;
  fetchBackendExitCode: number;
  fetchHarnessExitCode: number;
  isAncestorOfHarnessBranch: boolean;
  isDescendantOfBackendMain: boolean;
  untrackedFiles: string[];
  changedEntries: HarnessCheckoutChangedEntry[];
}

export function isAllowedHarnessPath(filePath: string): boolean {
  if (filePath === '.github/workflows/phase1b-staging-verify.yml') return true;
  if (filePath === 'backend/tests/phase1b-staging-harness.test.ts') return true;
  if (filePath === 'PHASE_1B_STAGING_HARNESS_IMPLEMENTATION_REPORT.md') return true;
  if (filePath === 'PHASE_1B_STAGING_HARNESS_FINAL_CORRECTION_REPORT.md') return true;
  if (
    filePath.startsWith('backend/scripts/phase1b-staging/') &&
    filePath.endsWith('.ts') &&
    !filePath.includes('..')
  ) {
    return true;
  }
  return false;
}

export function parseGitDiffRawOutput(rawDiff: string): HarnessCheckoutChangedEntry[] {
  const lines = rawDiff.split(/\r?\n/).filter((l) => l.length > 0);
  const out: HarnessCheckoutChangedEntry[] = [];
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) {
      throw new Error(`MALFORMED_GIT_DIFF_RAW: Missing tab separator in line "${line}".`);
    }
    if (parts.length > 2) {
      const metaPreview = parts[0] ?? '';
      const statusToken = metaPreview.trim().split(/\s+/)[4] ?? '';
      if (/^[RC]/i.test(statusToken)) {
        throw new Error(
          `DISALLOWED_GIT_CHANGE_STATUS: Rename/copy entries (${statusToken}) are forbidden in harness diff: "${line}".`,
        );
      }
      throw new Error(`MALFORMED_GIT_DIFF_RAW: Unexpected extra tab columns in line "${line}".`);
    }
    const metaRaw = parts[0]!.trim();
    const filePath = parts[1]!.trim();
    if (!metaRaw.startsWith(':') || !filePath) {
      throw new Error(`MALFORMED_GIT_DIFF_RAW: Invalid metadata prefix or empty path in "${line}".`);
    }
    const metaTokens = metaRaw.slice(1).split(/\s+/);
    if (metaTokens.length !== 5) {
      throw new Error(`MALFORMED_GIT_DIFF_RAW: Expected 5 metadata columns, got ${metaTokens.length} in "${line}".`);
    }
    const [srcMode, dstMode, srcSha, dstSha, status] = metaTokens as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (
      !/^[0-7]{6}$/.test(srcMode) ||
      !/^[0-7]{6}$/.test(dstMode) ||
      !/^[0-9a-f]{7,64}$/i.test(srcSha) ||
      !/^[0-9a-f]{7,64}$/i.test(dstSha) ||
      !/^[AMDTRCUX][0-9]*$/.test(status)
    ) {
      throw new Error(`MALFORMED_GIT_DIFF_RAW: Invalid mode, SHA, or status in "${line}".`);
    }
    out.push({ status, srcMode, mode: dstMode, path: filePath });
  }
  return out;
}

export function validateHarnessDiffEntries(entries: readonly HarnessCheckoutChangedEntry[]): void {
  if (entries.length === 0) {
    throw new Error('EMPTY_HARNESS_DIFF: No harness changes found relative to baseline.');
  }

  for (const entry of entries) {
    if (entry.extraPath) {
      throw new Error(
        `DISALLOWED_GIT_CHANGE_STATUS: Multi-path rename/copy entry forbidden (${entry.status}): ${entry.path} -> ${entry.extraPath}`,
      );
    }
    if (entry.path.startsWith('backend/src/') || entry.path.startsWith('backend/migrations/')) {
      throw new Error(
        `FROZEN_SOURCE_VIOLATION: Runtime/migration path modified in harness diff: ${entry.path}`,
      );
    }
    if (entry.status !== 'A' && entry.status !== 'M') {
      throw new Error(
        `DISALLOWED_GIT_CHANGE_STATUS: Only A/M changes allowed, got "${entry.status}" on ${entry.path}`,
      );
    }
    if (entry.mode !== '100644') {
      throw new Error(
        `DISALLOWED_FILE_MODE: Expected non-executable regular file mode 100644, got (${entry.mode}) on ${entry.path}`,
      );
    }
    if (entry.status === 'M' && entry.srcMode !== undefined && entry.srcMode !== '100644') {
      throw new Error(
        `DISALLOWED_FILE_MODE: File mode transition from ${entry.srcMode} to ${entry.mode} forbidden on ${entry.path}`,
      );
    }
    if (entry.status === 'A' && entry.srcMode !== undefined && entry.srcMode !== '000000') {
      throw new Error(
        `MALFORMED_GIT_DIFF_RAW: Added file expected srcMode 000000, got ${entry.srcMode} on ${entry.path}`,
      );
    }
    if (!isAllowedHarnessPath(entry.path)) {
      throw new Error(`DISALLOWED_HARNESS_PATH: Unexpected file modified/added in harness: ${entry.path}`);
    }
  }
}

export function verifyHarnessCheckoutScope(input: HarnessCheckoutVerifyInput): void {
  if (input.fetchBackendExitCode !== 0) {
    throw new Error(
      `HARNESS_FETCH_FAILED: Mandatory backend baseline fetch exited with code ${input.fetchBackendExitCode}.`,
    );
  }
  if (input.fetchHarnessExitCode !== 0) {
    throw new Error(
      `HARNESS_FETCH_FAILED: Mandatory harness branch fetch exited with code ${input.fetchHarnessExitCode}.`,
    );
  }
  if (!SAFE_HEX_SHA_RE.test(input.expectedBackendSha)) {
    throw new Error(`Invalid expectedBackendSha: "${input.expectedBackendSha}".`);
  }
  if (!SAFE_HEX_SHA_RE.test(input.expectedHarnessSha)) {
    throw new Error(`Invalid expectedHarnessSha: "${input.expectedHarnessSha}".`);
  }
  if (input.actualBackendSha !== input.expectedBackendSha) {
    throw new Error(
      `BACKEND_SHA_MISMATCH: checked-out backend (${input.actualBackendSha}) != expected (${input.expectedBackendSha}).`,
    );
  }
  if (input.actualHarnessSha !== input.expectedHarnessSha) {
    throw new Error(
      `HARNESS_SHA_MISMATCH: checked-out harness (${input.actualHarnessSha}) != expected (${input.expectedHarnessSha}).`,
    );
  }
  if (!input.isAncestorOfHarnessBranch) {
    throw new Error('HARNESS_ANCESTRY_FAILED: harness SHA is not an ancestor of verify/phase-1b-staging-harness.');
  }
  if (!input.isDescendantOfBackendMain) {
    throw new Error('HARNESS_BASE_FAILED: harness SHA does not descend from immutable main backend SHA.');
  }
  if (input.untrackedFiles.length > 0) {
    throw new Error(
      `UNTRACKED_FILES_DETECTED: Rejecting dirty harness checkout containing untracked files: ${input.untrackedFiles.join(', ')}`,
    );
  }

  validateHarnessDiffEntries(input.changedEntries);
}

export async function computeSha256Hex(content: string): Promise<string> {
  const webCrypto = (
    globalThis as unknown as {
      crypto?: {
        subtle?: { digest(alg: string, data: Uint8Array): Promise<ArrayBuffer> };
      };
    }
  ).crypto;
  if (!webCrypto?.subtle?.digest) {
    throw new Error('Web Crypto subtle.digest() is unavailable.');
  }
  const encoded = new TextEncoder().encode(content);
  const buf = await webCrypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyWorkflowArtifactConsistency(input: {
  workflowText: string;
  publishedWorkflowText: string;
  expectedSha256?: string;
  expectedByteLength?: number;
}): Promise<{ sha256: string; bytes: number; lines: number }> {
  const canonicalBytes = new TextEncoder().encode(input.workflowText).length;
  const publishedBytes = new TextEncoder().encode(input.publishedWorkflowText).length;
  const canonicalSha = await computeSha256Hex(input.workflowText);
  const publishedSha = await computeSha256Hex(input.publishedWorkflowText);

  if (canonicalBytes !== publishedBytes || canonicalSha !== publishedSha) {
    throw new Error(
      `STALE_WORKFLOW_ARTIFACT: Standalone published workflow (bytes=${publishedBytes}, sha256=${publishedSha}) differs from canonical workflow (bytes=${canonicalBytes}, sha256=${canonicalSha}).`,
    );
  }
  if (input.expectedByteLength !== undefined && canonicalBytes !== input.expectedByteLength) {
    throw new Error(
      `STALE_WORKFLOW_SIZE: Expected ${input.expectedByteLength} bytes, got ${canonicalBytes} bytes.`,
    );
  }
  if (input.expectedSha256 !== undefined && canonicalSha !== input.expectedSha256) {
    throw new Error(
      `STALE_WORKFLOW_HASH: Expected sha256 ${input.expectedSha256}, got ${canonicalSha}.`,
    );
  }
  return {
    sha256: canonicalSha,
    bytes: canonicalBytes,
    lines: input.workflowText.split(/\r?\n/).length,
  };
}

export function extractJobBlock(workflowYaml: string, jobKey: string): string {
  const lines = workflowYaml.split(/\r?\n/);
  const startPrefix = `  ${jobKey}:`;
  const startIdx = lines.findIndex((line) => line === startPrefix);
  if (startIdx < 0) {
    throw new Error(`Missing workflow job block "${jobKey}".`);
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(line)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join('\n');
}

export const EXPECTED_APPLIED_MIGRATIONS = [
  '0001_init.sql',
  '0002_seed_defaults.sql',
  '0003_circuit_window.sql',
  '0004_d1_write_budget.sql',
] as const;

const FORBIDDEN_D1_WRITE_SQL_RE =
  /\b(CREATE|INSERT|UPDATE|DELETE|ALTER|DROP|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM)\b/i;

function extractD1CommandsFromJob(jobBlock: string): string[] {
  const nonCommentBlock = jobBlock
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  if (/\bwrangler\s+d1\s+migrations\b/i.test(nonCommentBlock)) {
    throw new Error(
      'JOB_A_MIGRATIONS_COMMAND_VIOLATION: Job A must not invoke "wrangler d1 migrations" (use pure SELECT queries via d1 execute).',
    );
  }
  if (/\bwrangler\s+d1\s+execute\b[^\n]*--file\b/i.test(nonCommentBlock)) {
    throw new Error(
      'JOB_A_D1_FILE_VIOLATION: Job A must not pass --file to wrangler d1 execute.',
    );
  }

  const commands: string[] = [];
  const cmdRe = /wrangler\s+d1\s+execute[\s\S]*?--command\s+(?:"([^"]*)"|'([^']*)')/g;
  for (const match of nonCommentBlock.matchAll(cmdRe)) {
    const sql = (match[1] ?? match[2] ?? '').trim();
    if (!sql) {
      throw new Error('JOB_A_D1_EMPTY_SQL_VIOLATION: Empty SQL --command encountered in Job A.');
    }
    commands.push(sql);
  }
  return commands;
}

export function auditJobAMigrationInspectionReadOnly(jobABlock: string): string[] {
  if (/\bD1:(Edit|Write)\b/i.test(jobABlock)) {
    throw new Error(
      'JOB_A_READONLY_TOKEN_VIOLATION: Job A must never request D1:Edit or D1:Write permissions.',
    );
  }

  const sqlCommands = extractD1CommandsFromJob(jobABlock);
  if (sqlCommands.length === 0) {
    throw new Error(
      'JOB_A_MISSING_SELECT_MIGRATION_CHECK: Expected read-only D1 SELECT queries in Job A.',
    );
  }

  for (const sql of sqlCommands) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (!/^SELECT\b/i.test(normalized)) {
      throw new Error(
        `JOB_A_D1_WRITE_SQL_VIOLATION: Job A D1 command must start with SELECT, got: ${normalized}`,
      );
    }
    const withoutTrailingSemi = normalized.replace(/;\s*$/, '');
    if (withoutTrailingSemi.includes(';')) {
      throw new Error(
        `JOB_A_D1_WRITE_SQL_VIOLATION: Multi-statement SQL is forbidden in Job A: ${normalized}`,
      );
    }
    if (FORBIDDEN_D1_WRITE_SQL_RE.test(normalized)) {
      throw new Error(
        `JOB_A_D1_WRITE_SQL_VIOLATION: Forbidden mutating/DDL keyword in Job A SQL: ${normalized}`,
      );
    }
  }

  const hasSqliteMasterTableCheck = sqlCommands.some(
    (s) => /sqlite_master/i.test(s) && /d1_migrations/i.test(s),
  );
  const hasAppliedMigrationsSelect = sqlCommands.some((s) =>
    /FROM\s+d1_migrations\b/i.test(s),
  );
  if (!hasSqliteMasterTableCheck || !hasAppliedMigrationsSelect) {
    throw new Error(
      'JOB_A_MISSING_SELECT_MIGRATION_CHECK: Job A must inspect both sqlite_master (for d1_migrations existence) and d1_migrations rows via SELECT.',
    );
  }

  for (const mig of EXPECTED_APPLIED_MIGRATIONS) {
    if (!jobABlock.includes(mig)) {
      throw new Error(
        `JOB_A_MISSING_EXPECTED_MIGRATION: Job A migration check must require ${mig}.`,
      );
    }
  }

  if (/\?\.\[\s*0\s*\]\s*\?\.\s*results\b|\bresults\s*\|\|\s*\[\s*\]/i.test(jobABlock)) {
    throw new Error(
      'JOB_A_FAIL_OPEN_D1_PARSE_VIOLATION: Job A D1 parsers must fail closed without "?.[0]?.results" or "results || []" fallbacks.',
    );
  }

  return sqlCommands;
}

export const EXPECTED_BASELINE_COUNT_FIELDS = [
  'providers',
  'credentials',
  'fallback_groups',
  'models',
  'gateway_clients',
  'gateway_requests',
  'usage_events',
  'usage_daily',
  'audit_events',
  'alert_events',
  'hosting_metrics',
  'd1_write_budget_daily',
  'total_reservations',
  'active_reservations',
  'quota_snapshots',
  'rate_limit_windows',
  'rotation_state',
  'settings',
] as const;

export type BaselineCountField = (typeof EXPECTED_BASELINE_COUNT_FIELDS)[number];

export interface IncompleteRunRow {
  id: string;
  resource_id: string;
  created_at: number;
}

export interface SettingSnapshotRow {
  key: string;
  value_json: string;
}

export interface RoutingSnapshotRow {
  id: string;
  selection_strategy: string;
  free_only: number;
  auto_routing_enabled: number;
  max_total_attempts: number;
  max_per_provider_attempts: number;
  request_timeout_ms: number;
  cooldown_seconds: number;
  circuit_failure_threshold: number;
  circuit_window_seconds: number;
  circuit_cooldown_seconds: number;
  retry_policy_json: string;
  is_active: number;
}

function parseSingleD1SuccessBatch(raw: unknown, label: string): Record<string, unknown>[] {
  let decoded = raw;
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`MALFORMED_D1_JSON (${label}): ${detail}`);
    }
  }
  if (!Array.isArray(decoded) || decoded.length !== 1) {
    throw new Error(`UNCERTAIN_D1_RESPONSE (${label}): Expected single-batch JSON array.`);
  }
  const batch = decoded[0] as Record<string, unknown> | undefined;
  if (!batch || typeof batch !== 'object' || Array.isArray(batch) || batch.success !== true || !Array.isArray(batch.results)) {
    throw new Error(`UNCERTAIN_D1_RESPONSE (${label}): Query did not report success=true with results array.`);
  }
  return batch.results as Record<string, unknown>[];
}

export function verifyReadOnlyD1MigrationResponses(input: {
  tableExistsResponse: unknown;
  migrationsRowsResponse: unknown;
  localMigrationFiles?: readonly string[];
  expectedMigrations?: readonly string[];
}): string[] {
  const expected = input.expectedMigrations ?? EXPECTED_APPLIED_MIGRATIONS;

  const tableRows = parseSingleD1SuccessBatch(input.tableExistsResponse, 'sqlite_master');
  if (tableRows.length !== 1 || tableRows[0]?.name !== 'd1_migrations') {
    throw new Error('MISSING_D1_MIGRATIONS_TABLE: d1_migrations table is missing on staging D1.');
  }

  if (input.localMigrationFiles) {
    const sortedLocal = [...input.localMigrationFiles].filter((f) => f.endsWith('.sql')).sort();
    if (
      sortedLocal.length !== expected.length ||
      expected.some((name, idx) => sortedLocal[idx] !== name)
    ) {
      throw new Error(
        `LOCAL_MIGRATIONS_MISMATCH: Expected ${JSON.stringify(expected)}, got ${JSON.stringify(sortedLocal)}.`,
      );
    }
  }

  const appliedRows = parseSingleD1SuccessBatch(input.migrationsRowsResponse, 'd1_migrations');
  const names = appliedRows.map((row) => (typeof row.name === 'string' ? row.name : ''));
  if (names.some((name) => name.length === 0)) {
    throw new Error('MALFORMED_D1_MIGRATION_ROW: Found null or empty migration name in d1_migrations.');
  }
  if (names.length !== expected.length || expected.some((name, idx) => names[idx] !== name)) {
    throw new Error(
      `D1_MIGRATIONS_MISMATCH: Expected ${JSON.stringify(expected)}, got ${JSON.stringify(names)}.`,
    );
  }
  return names;
}

export function parseJobAIncompleteRunsResponse(rawJsonOrParsed: unknown): IncompleteRunRow[] {
  const rows = parseSingleD1SuccessBatch(rawJsonOrParsed, 'incomplete_runs');
  const parsedRows: IncompleteRunRow[] = [];
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.id !== 'string' ||
      row.id.trim().length === 0 ||
      typeof row.resource_id !== 'string' ||
      row.resource_id.trim().length === 0 ||
      typeof row.created_at !== 'number' ||
      !Number.isSafeInteger(row.created_at) ||
      row.created_at < 0
    ) {
      throw new Error(
        `MALFORMED_INCOMPLETE_RUN_ROW: Invalid incomplete-run row: ${JSON.stringify(row)}`,
      );
    }
    parsedRows.push({
      id: row.id,
      resource_id: row.resource_id,
      created_at: row.created_at,
    });
  }
  return parsedRows;
}

export function parseJobATableCountsResponse(
  rawJsonOrParsed: unknown,
): Record<BaselineCountField, number> {
  const rows = parseSingleD1SuccessBatch(rawJsonOrParsed, 'table_counts');
  if (rows.length !== 1) {
    throw new Error(`UNCERTAIN_D1_RESPONSE (table_counts): Expected 1 row, got ${rows.length}.`);
  }
  const row = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('MALFORMED_TABLE_COUNTS_ROW: Expected plain object row.');
  }
  const out = {} as Record<BaselineCountField, number>;
  for (const field of EXPECTED_BASELINE_COUNT_FIELDS) {
    const val = (row as Record<string, unknown>)[field];
    if (
      !Object.prototype.hasOwnProperty.call(row, field) ||
      typeof val !== 'number' ||
      !Number.isSafeInteger(val) ||
      val < 0
    ) {
      throw new Error(
        `INVALID_TABLE_COUNT: Field "${field}" must be a non-negative integer, got ${JSON.stringify(val)}.`,
      );
    }
    out[field] = val;
  }
  return out;
}

export function parseJobASettingsResponse(rawJsonOrParsed: unknown): SettingSnapshotRow[] {
  const rows = parseSingleD1SuccessBatch(rawJsonOrParsed, 'settings');
  const seenKeys = new Set<string>();
  const out: SettingSnapshotRow[] = [];
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.key !== 'string' ||
      row.key.trim().length === 0 ||
      typeof row.value_json !== 'string' ||
      row.value_json.trim().length === 0
    ) {
      throw new Error(`MALFORMED_SETTINGS_ROW: Invalid settings row: ${JSON.stringify(row)}`);
    }
    if (seenKeys.has(row.key)) {
      throw new Error(`DUPLICATE_SETTINGS_KEY: Duplicate setting key "${row.key}".`);
    }
    seenKeys.add(row.key);
    try {
      JSON.parse(row.value_json);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`MALFORMED_SETTINGS_VALUE_JSON: Invalid JSON for "${row.key}": ${detail}`);
    }
    out.push({ key: row.key, value_json: row.value_json });
  }
  return out;
}

export function parseJobARoutingPoliciesResponse(rawJsonOrParsed: unknown): RoutingSnapshotRow[] {
  const rows = parseSingleD1SuccessBatch(rawJsonOrParsed, 'routing_policies');
  if (rows.length === 0) {
    throw new Error('MISSING_ROUTING_POLICY: Expected at least one routing_policies row.');
  }
  const intCols = [
    'free_only',
    'auto_routing_enabled',
    'max_total_attempts',
    'max_per_provider_attempts',
    'request_timeout_ms',
    'cooldown_seconds',
    'circuit_failure_threshold',
    'circuit_window_seconds',
    'circuit_cooldown_seconds',
    'is_active',
  ] as const;
  const out: RoutingSnapshotRow[] = [];
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.id !== 'string' ||
      row.id.trim().length === 0 ||
      typeof row.selection_strategy !== 'string' ||
      row.selection_strategy.trim().length === 0 ||
      typeof row.retry_policy_json !== 'string'
    ) {
      throw new Error(`MALFORMED_ROUTING_ROW: Invalid routing_policies row: ${JSON.stringify(row)}`);
    }
    for (const col of intCols) {
      const v = row[col];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
        throw new Error(
          `MALFORMED_ROUTING_ROW: Invalid integer column "${col}": ${JSON.stringify(v)}`,
        );
      }
    }
    try {
      JSON.parse(row.retry_policy_json);
    } catch (err) {
      throw new Error(
        `MALFORMED_ROUTING_ROW: Invalid retry_policy_json for "${row.id}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    out.push({
      id: row.id,
      selection_strategy: row.selection_strategy,
      free_only: Number(row.free_only),
      auto_routing_enabled: Number(row.auto_routing_enabled),
      max_total_attempts: Number(row.max_total_attempts),
      max_per_provider_attempts: Number(row.max_per_provider_attempts),
      request_timeout_ms: Number(row.request_timeout_ms),
      cooldown_seconds: Number(row.cooldown_seconds),
      circuit_failure_threshold: Number(row.circuit_failure_threshold),
      circuit_window_seconds: Number(row.circuit_window_seconds),
      circuit_cooldown_seconds: Number(row.circuit_cooldown_seconds),
      retry_policy_json: row.retry_policy_json,
      is_active: Number(row.is_active),
    });
  }
  return out;
}

export function verifyJobFParityResponses(input: {
  incompleteRunsResponse: unknown;
  countsResponse: unknown;
  settingsResponse: unknown;
  routingResponse?: unknown;
  baselineCounts: Record<BaselineCountField, number>;
  baselineSettings: SettingSnapshotRow[];
  baselineRouting?: RoutingSnapshotRow[];
}): { counts: Record<BaselineCountField, number>; settingsCount: number } {
  const incomplete = parseJobAIncompleteRunsResponse(input.incompleteRunsResponse);
  if (incomplete.length > 0) {
    throw new Error(
      `PARITY_FAILED (incomplete_runs): Found ${incomplete.length} incomplete run journal(s): ${JSON.stringify(incomplete)}`,
    );
  }

  const currentSettings = parseJobASettingsResponse(input.settingsResponse);
  if (JSON.stringify(currentSettings) !== JSON.stringify(input.baselineSettings)) {
    throw new Error(
      `PARITY_FAILED (settings): Staging settings drifted from Job A baseline (baseline=${input.baselineSettings.length}, current=${currentSettings.length}).`,
    );
  }

  if (input.routingResponse !== undefined && input.baselineRouting !== undefined) {
    const currentRouting = parseJobARoutingPoliciesResponse(input.routingResponse);
    if (JSON.stringify(currentRouting) !== JSON.stringify(input.baselineRouting)) {
      throw new Error('PARITY_FAILED (routing_policies): Staging routing policy drifted from Job A baseline.');
    }
  }

  const counts = parseJobATableCountsResponse(input.countsResponse);
  for (const col of EXPECTED_BASELINE_COUNT_FIELDS) {
    if (counts[col] !== input.baselineCounts[col]) {
      throw new Error(
        `PARITY_FAILED (counts[${col}]): baseline=${input.baselineCounts[col]} current=${counts[col]}`,
      );
    }
  }

  return { counts, settingsCount: currentSettings.length };
}

export const JOB_E_TEST_DAILY_WRITE_CAP = 300;
export const JOB_E_HARD_STOP_CAP = Math.floor(JOB_E_TEST_DAILY_WRITE_CAP * 0.995); // 298
export const JOB_E_WORST_CASE_SETTLED_E1_WRITES = 45;
export const JOB_E_WORST_CASE_SETTLED_E2_WRITES = 50;
export const JOB_E_RESERVE_NON_STREAM_WRITES = 92;
export const JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES = 22;
export const JOB_E_MAX_PEAK_RESERVE_PATH =
  JOB_E_WORST_CASE_SETTLED_E1_WRITES +
  JOB_E_WORST_CASE_SETTLED_E2_WRITES +
  JOB_E_RESERVE_NON_STREAM_WRITES +
  JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES; // 209
export const JOB_E_MAX_PREEXISTING_EFFECTIVE_WRITES = 80; // 80 + 209 = 289 <= 298 (9+ writes hard margin)

export interface JobEBudgetPlan {
  dailyCap: number;
  hardStopCap: number;
  effectiveExistingUsed: number;
  maxPreexistingAllowed: number;
  projectedWorstCasePeak: number;
  remainingMargin: number;
}

export function evaluateJobEPrecheckBudget(input: {
  dailyCap?: number;
  existingObservedWrites: number;
  existingEstimatedWrites: number;
  existingReservedWrites: number;
  legacySeedFloor?: number;
}): JobEBudgetPlan {
  const dailyCap = input.dailyCap ?? JOB_E_TEST_DAILY_WRITE_CAP;
  if (!Number.isInteger(dailyCap) || dailyCap < 250 || dailyCap > 1000) {
    throw new Error(`INVALID_JOB_E_BUDGET_CAP: Synthetic cap (${dailyCap}) must be an integer in [250, 1000].`);
  }
  const hardStopCap = Math.floor(dailyCap * 0.995);
  const maxPreexistingAllowed = Math.max(0, hardStopCap - JOB_E_MAX_PEAK_RESERVE_PATH - 9);
  const effectiveExistingUsed =
    Math.max(input.existingObservedWrites, input.existingEstimatedWrites, input.legacySeedFloor ?? 0) +
    Math.max(0, input.existingReservedWrites);

  const projectedWorstCasePeak = effectiveExistingUsed + JOB_E_MAX_PEAK_RESERVE_PATH;
  const remainingMargin = hardStopCap - projectedWorstCasePeak;

  if (effectiveExistingUsed > maxPreexistingAllowed || projectedWorstCasePeak > hardStopCap) {
    throw new Error(
      `ABORT_BUDGET_PRECHECK_EXCEEDED: Existing staging effective D1 writes (${effectiveExistingUsed}) exceed safe maximum (${maxPreexistingAllowed}) for synthetic cap=${dailyCap} (hardStop=${hardStopCap}, worstCasePeak=${projectedWorstCasePeak}).`,
    );
  }

  return {
    dailyCap,
    hardStopCap,
    effectiveExistingUsed,
    maxPreexistingAllowed,
    projectedWorstCasePeak,
    remainingMargin,
  };
}

export interface JobFKvParityInput {
  baselinePresent: string;
  baselineSha256?: string | null;
  baselineExpirationRaw?: string | number | null;
  baselineMetadataSha256?: string | null;
  postStatus: number;
  postSha256?: string | null;
  postExpiration?: number | null;
  postMetadataSha256?: string | null;
  incompleteRunsCount: number;
  upstreamJobResults: Array<{ job: string; result: string }>;
  nowSec?: number;
}

export interface JobFKvParityResult {
  passed: boolean;
  outcome:
    | 'PASS_ABSENT'
    | 'PASS_RESTORED_OR_UNCHANGED'
    | 'EXPECTED_NATURAL_EXPIRATION'
    | 'UNEXPECTED_DATA_LOSS'
    | 'UNEXPECTED_KEY_PRESENT'
    | 'KV_VALUE_DRIFT'
    | 'KV_EXPIRATION_DRIFT'
    | 'KV_METADATA_DRIFT'
    | 'PARITY_CONFIG_INVALID'
    | 'KV_HTTP_ERROR';
  reason: string;
}

function parseJobFKvExpiration(raw: unknown): number | null | 'INVALID' {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : 'INVALID';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'null') return null;
    if (!/^\d+$/.test(trimmed)) return 'INVALID';
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 'INVALID';
  }
  return 'INVALID';
}

export function evaluateJobFKvParity(input: JobFKvParityInput): JobFKvParityResult {
  if (!Number.isSafeInteger(input.incompleteRunsCount) || input.incompleteRunsCount < 0) {
    return {
      passed: false,
      outcome: 'PARITY_CONFIG_INVALID',
      reason: `Invalid incompleteRunsCount: ${String(input.incompleteRunsCount)}.`,
    };
  }
  const sha64Re = /^[0-9a-f]{64}$/i;
  if (input.baselinePresent === 'false') {
    if (input.postStatus === 404) {
      return {
        passed: true,
        outcome: 'PASS_ABSENT',
        reason: 'KV key remained absent (HTTP 404) matching baseline.',
      };
    }
    if (input.postStatus === 200) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_KEY_PRESENT',
        reason: 'Expected absent KV key (HTTP 404), but key exists after run (HTTP 200).',
      };
    }
    return {
      passed: false,
      outcome: 'KV_HTTP_ERROR',
      reason: `Unexpected KV read HTTP status ${String(input.postStatus)} on pre-absent key.`,
    };
  }

  if (input.baselinePresent !== 'true') {
    return {
      passed: false,
      outcome: 'PARITY_CONFIG_INVALID',
      reason: `Missing or invalid BASELINE_KV_MODELS_PUBLIC_PRESENT ("${String(input.baselinePresent)}").`,
    };
  }

  const baseSha = (input.baselineSha256 ?? '').trim().toLowerCase();
  const baseMetaSha = (input.baselineMetadataSha256 ?? '').trim().toLowerCase();
  if (!sha64Re.test(baseSha) || !sha64Re.test(baseMetaSha)) {
    return {
      passed: false,
      outcome: 'PARITY_CONFIG_INVALID',
      reason: 'Missing or invalid BASELINE_KV_MODELS_PUBLIC_SHA256 / BASELINE_KV_MODELS_PUBLIC_METADATA_SHA256.',
    };
  }
  const baseExp = parseJobFKvExpiration(input.baselineExpirationRaw);
  if (baseExp === 'INVALID') {
    return {
      passed: false,
      outcome: 'PARITY_CONFIG_INVALID',
      reason: `Invalid BASELINE_KV_MODELS_PUBLIC_EXPIRATION ("${String(input.baselineExpirationRaw)}").`,
    };
  }

  if (input.postStatus === 200) {
    const postSha = (input.postSha256 ?? '').trim().toLowerCase();
    const postMetaSha = (input.postMetadataSha256 ?? '').trim().toLowerCase();
    const postExp = parseJobFKvExpiration(input.postExpiration ?? null);
    if (!sha64Re.test(postSha) || postSha !== baseSha) {
      return {
        passed: false,
        outcome: 'KV_VALUE_DRIFT',
        reason: `Pre-existing KV value SHA-256 drifted (baseline=${baseSha}, current=${postSha || 'missing'}).`,
      };
    }
    if (postExp === 'INVALID' || postExp !== baseExp) {
      return {
        passed: false,
        outcome: 'KV_EXPIRATION_DRIFT',
        reason: `Pre-existing KV expiration drifted (baseline=${String(baseExp)}, current=${String(postExp)}).`,
      };
    }
    if (!sha64Re.test(postMetaSha) || postMetaSha !== baseMetaSha) {
      return {
        passed: false,
        outcome: 'KV_METADATA_DRIFT',
        reason: `Pre-existing KV metadata SHA-256 drifted (baseline=${baseMetaSha}, current=${postMetaSha || 'missing'}).`,
      };
    }
    return {
      passed: true,
      outcome: 'PASS_RESTORED_OR_UNCHANGED',
      reason: `Pre-existing KV value, metadata, and expiration (${String(baseExp)}) match baseline identically.`,
    };
  }

  if (input.postStatus === 404) {
    // Distinguish expected natural expiration from unexpected data loss ONLY when ALL 4
    // independently verifiable conditions hold fail-closed.
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(nowSec) || nowSec < 0) {
      return {
        passed: false,
        outcome: 'PARITY_CONFIG_INVALID',
        reason: `Invalid nowSec timestamp (${String(nowSec)}).`,
      };
    }
    if (baseExp === null) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_DATA_LOSS',
        reason: 'Pre-existing permanent KV key (expiration=null) is missing (HTTP 404); permanent keys cannot naturally expire.',
      };
    }
    if (nowSec < baseExp) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_DATA_LOSS',
        reason: `Pre-existing KV key is missing (HTTP 404) before its baseline expiration elapsed (nowSec=${nowSec} < baseExp=${baseExp}).`,
      };
    }
    if (input.incompleteRunsCount !== 0) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_DATA_LOSS',
        reason: `Pre-existing KV key is missing (HTTP 404) while ${input.incompleteRunsCount} incomplete staging run journal(s) remain uncleaned.`,
      };
    }
    if (!Array.isArray(input.upstreamJobResults) || input.upstreamJobResults.length === 0) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_DATA_LOSS',
        reason: 'Cannot verify natural expiration without explicit upstream mutating job status records.',
      };
    }
    const failedUpstream = input.upstreamJobResults.filter(
      (j) => j.result !== 'success' && j.result !== 'skipped',
    );
    if (failedUpstream.length > 0) {
      return {
        passed: false,
        outcome: 'UNEXPECTED_DATA_LOSS',
        reason: `Pre-existing KV key missing (HTTP 404) after non-clean upstream job termination (${failedUpstream.map((j) => `${j.job}=${j.result}`).join(', ')}); refusing natural-expiration classification.`,
      };
    }
    return {
      passed: true,
      outcome: 'EXPECTED_NATURAL_EXPIRATION',
      reason: `Expected natural KV expiration independently verified: baselineExpiration=${baseExp} <= nowSec=${nowSec}, incompleteRuns=0, all executed upstream cleanup completed.`,
    };
  }

  return {
    passed: false,
    outcome: 'KV_HTTP_ERROR',
    reason: `Unexpected KV read HTTP status ${String(input.postStatus)} verifying pre-existing key.`,
  };
}

export function auditJobFFailClosedParsingAndParity(jobFBlock: string): void {
  if (/\?\.\[\s*0\s*\]\s*\?\.\s*results\b|\bresults\s*\|\|\s*\[\s*\]/i.test(jobFBlock)) {
    throw new Error(
      'JOB_F_FAIL_OPEN_D1_PARSE_VIOLATION: Job F D1 parsers must fail closed without "?.[0]?.results" or "results || []" fallbacks.',
    );
  }
  for (const field of ['hosting_metrics', 'd1_write_budget_daily', 'total_reservations', 'quota_snapshots', 'rate_limit_windows', 'rotation_state']) {
    if (!jobFBlock.includes(field) || (!jobFBlock.includes(`"${field}"`) && !jobFBlock.includes(`'${field}'`))) {
      throw new Error(
        `JOB_F_MISSING_PARITY_TABLE: Job F parity check must include "${field}" in both SQL query and JS verification loop.`,
      );
    }
  }
  if (!jobFBlock.includes('batch.success !== true')) {
    throw new Error(
      'JOB_F_MISSING_BATCH_SUCCESS_CHECK: Job F inline D1 parsers must explicitly enforce batch.success === true.',
    );
  }
  if (!jobFBlock.includes('BASELINE_KV_MODELS_PUBLIC_SHA256')) {
    throw new Error(
      'JOB_F_MISSING_KV_VALUE_PARITY: Job F must verify SHA-256 value preservation when BASELINE_KV_MODELS_PUBLIC_PRESENT == "true".',
    );
  }
  for (const requiredMarker of [
    'BASELINE_KV_MODELS_PUBLIC_EXPIRATION',
    'BASELINE_KV_MODELS_PUBLIC_METADATA_SHA256',
    'foundExactKey',
    'paginationCompleted',
    'EXPECTED_NATURAL_EXPIRATION',
    'UNEXPECTED_DATA_LOSS',
    'UPSTREAM_JOB_C_RESULT',
    'INCOMPLETE_RUNS_COUNT',
  ]) {
    if (!jobFBlock.includes(requiredMarker)) {
      throw new Error(
        `JOB_F_MISSING_KV_TTL_PARITY_GUARD: Job F must explicitly enforce "${requiredMarker}" in fail-closed KV parity inspection.`,
      );
    }
  }
  auditJobFAdminTokenOrdering(jobFBlock);
}

export interface JobFAdminLockdownInput {
  jobBResult: string;
  jobBAdminHashTouched: string;
  jobCResult: string;
  jobDResult: string;
  jobEResult: string;
}

/**
 * Determines fail-closed whether Job F must scramble OWNER_ADMIN_TOKEN_HASH.
 * Skips scrambling ONLY when Job B explicitly reported admin_hash_touched=false
 * before aborting and Jobs C/D/E were all skipped; any exposure or uncertainty
 * requires fail-closed scrambling.
 */
export function shouldJobFScrambleAdminToken(input: JobFAdminLockdownInput): {
  scramble: boolean;
  reason: string;
} {
  const bResult = input.jobBResult.trim();
  const touched = input.jobBAdminHashTouched.trim();
  const cResult = input.jobCResult.trim();
  const dResult = input.jobDResult.trim();
  const eResult = input.jobEResult.trim();

  if (
    touched === 'false' &&
    bResult !== 'success' &&
    cResult === 'skipped' &&
    dResult === 'skipped' &&
    eResult === 'skipped'
  ) {
    return {
      scramble: false,
      reason: `Job B (${bResult || 'unknown'}) aborted before modifying OWNER_ADMIN_TOKEN_HASH and Jobs C/D/E were skipped.`,
    };
  }
  if (touched === 'true') {
    return {
      scramble: true,
      reason: 'Job B marked OWNER_ADMIN_TOKEN_HASH touched; enforcing fail-closed lockdown.',
    };
  }
  if (cResult !== 'skipped' || dResult !== 'skipped' || eResult !== 'skipped') {
    return {
      scramble: true,
      reason: `Upstream mutating job(s) ran (C=${cResult}, D=${dResult}, E=${eResult}); enforcing fail-closed lockdown.`,
    };
  }
  return {
    scramble: true,
    reason: `Uncertain or exposed admin hash state (B=${bResult || 'unknown'}, admin_hash_touched=${touched || 'empty'}); failing closed by scrambling OWNER_ADMIN_TOKEN_HASH.`,
  };
}

export function verifyMainHarnessWorkflowSync(input: {
  executingWorkflowBlobSha: string;
  harnessWorkflowBlobSha: string;
  executingCommitSha: string;
  harnessCommitSha: string;
}): { synced: true; blobSha: string } {
  if (!SAFE_HEX_SHA_RE.test(input.executingWorkflowBlobSha)) {
    throw new Error(
      `WORKFLOW_MAIN_HARNESS_DESYNC: Invalid executing workflow blob SHA "${input.executingWorkflowBlobSha}".`,
    );
  }
  if (!SAFE_HEX_SHA_RE.test(input.harnessWorkflowBlobSha)) {
    throw new Error(
      `WORKFLOW_MAIN_HARNESS_DESYNC: Invalid harness workflow blob SHA "${input.harnessWorkflowBlobSha}".`,
    );
  }
  if (input.executingWorkflowBlobSha !== input.harnessWorkflowBlobSha) {
    throw new Error(
      `WORKFLOW_MAIN_HARNESS_DESYNC: Executing main workflow (${input.executingCommitSha}, blob ${input.executingWorkflowBlobSha}) differs from pinned harness workflow (${input.harnessCommitSha}, blob ${input.harnessWorkflowBlobSha}). Sync PR #1 into verify/phase-1b-staging-harness and update .github/workflows/phase1b-staging-verify.yml on main.`,
    );
  }
  return { synced: true, blobSha: input.executingWorkflowBlobSha };
}

export function auditJobAMainHarnessWorkflowSync(jobABlock: string): void {
  for (const marker of [
    'WORKFLOW_MAIN_HARNESS_DESYNC',
    'EXEC_WF_BLOB',
    'HARNESS_WF_BLOB',
    'GITHUB_SHA',
  ]) {
    if (!jobABlock.includes(marker)) {
      throw new Error(
        `JOB_A_MISSING_WORKFLOW_SYNC_GUARD: Job A must verify executing workflow blob matches harness commit via "${marker}".`,
      );
    }
  }
}

export function auditJobBAdminTokenAndRateLimitSafety(jobBBlock: string): void {
  const prelockIdx = jobBBlock.indexOf('PRELOCK_CREDENTIALS_COUNT');
  const prelockGateIdx = jobBBlock.indexOf('LIVE_CREDENTIALS_COUNT="${PRELOCK_CREDENTIALS_COUNT}"');
  const ephemSecretPutIdx = jobBBlock.indexOf('"$EPHEM_HASH" | pnpm exec wrangler secret put OWNER_ADMIN_TOKEN_HASH');
  const secretPutIdx = ephemSecretPutIdx >= 0 ? ephemSecretPutIdx : jobBBlock.indexOf('wrangler secret put OWNER_ADMIN_TOKEN_HASH');
  const postlockRecheckIdx = jobBBlock.indexOf('LIVE_CREDS_JSON=');
  if (prelockIdx < 0 || prelockGateIdx < 0 || secretPutIdx < 0 || prelockIdx > secretPutIdx || prelockGateIdx > secretPutIdx) {
    throw new Error(
      'JOB_B_PRELOCK_KEYGATE_ORDER_VIOLATION: Job B must validate credentials count & key-gate BEFORE mutating OWNER_ADMIN_TOKEN_HASH.',
    );
  }
  if (postlockRecheckIdx < 0 || postlockRecheckIdx < secretPutIdx) {
    throw new Error(
      'JOB_B_POSTLOCK_RECHECK_MISSING: Job B must recheck live credentials count AFTER locking OWNER_ADMIN_TOKEN_HASH to prevent TOCTOU races.',
    );
  }
  if (!jobBBlock.includes('admin_hash_touched')) {
    throw new Error(
      'JOB_B_MISSING_ADMIN_HASH_TOUCHED_OUTPUT: Job B must export admin_hash_touched output fail-closed.',
    );
  }
  if (!jobBBlock.includes('STAGING_HARNESS_JOB=job-b-smoke')) {
    throw new Error(
      'JOB_B_MISSING_RATE_LIMIT_SAFE_SMOKE: Job B must execute STAGING_HARNESS_JOB=job-b-smoke so admin:global rate_limit_windows rows are cleaned up.',
    );
  }
  if (/curl[^\n]*\/admin\/v1\/session/.test(jobBBlock)) {
    throw new Error(
      'JOB_B_RAW_SESSION_CURL_VIOLATION: Job B must not invoke raw curl /admin/v1/session without rate_limit_windows cleanup.',
    );
  }
}

export function auditJobFAdminTokenOrdering(jobFBlock: string): void {
  if (!jobFBlock.includes('UPSTREAM_JOB_B_ADMIN_HASH_TOUCHED')) {
    throw new Error(
      'JOB_F_MISSING_ADMIN_HASH_TOUCHED_GATE: Job F must inspect UPSTREAM_JOB_B_ADMIN_HASH_TOUCHED before scrambling OWNER_ADMIN_TOKEN_HASH.',
    );
  }
  const parityIdx = jobFBlock.indexOf('POST-RUN CLEANLINESS, ROUTING & SETTINGS PARITY PASSED');
  const scrambleIdx = jobFBlock.indexOf('wrangler secret put OWNER_ADMIN_TOKEN_HASH');
  if (parityIdx < 0 || scrambleIdx < 0 || scrambleIdx < parityIdx) {
    throw new Error(
      'JOB_F_ADMIN_LOCKDOWN_ORDER_VIOLATION: Job F must run read-only D1 & KV parity checks before its gated if:always() OWNER_ADMIN_TOKEN_HASH lockdown step.',
    );
  }
}

export function auditJobAKvBaselineCapture(jobABlock: string): void {
  for (const marker of [
    'baseline_kv_models_public_present',
    'baseline_kv_models_public_sha256',
    'baseline_kv_models_public_expiration',
    'baseline_kv_models_public_metadata_sha256',
    'foundExactKey',
    'paginationCompleted',
  ]) {
    if (!jobABlock.includes(marker)) {
      throw new Error(
        `JOB_A_MISSING_KV_BASELINE_CAPTURE: Job A must capture "${marker}" with fail-closed KV keys pagination.`,
      );
    }
  }
}

export function auditJobBKvPreflightGate(jobBBlock: string): void {
  const preflightIdx = jobBBlock.indexOf('STAGING_HARNESS_JOB=kv-preflight');
  const secretPutIdx = jobBBlock.indexOf('wrangler secret put OWNER_ADMIN_TOKEN_HASH');
  if (preflightIdx < 0) {
    throw new Error(
      'JOB_B_MISSING_KV_EXPIRATION_PREFLIGHT: Job B must run STAGING_HARNESS_JOB=kv-preflight before any staging mutation.',
    );
  }
  if (secretPutIdx < 0 || preflightIdx > secretPutIdx) {
    throw new Error(
      'JOB_B_KV_PREFLIGHT_ORDER_VIOLATION: Job B must run KV expiration preflight BEFORE modifying OWNER_ADMIN_TOKEN_HASH or deploying.',
    );
  }
}

export function auditWorkflowJobTimeouts(workflowYaml: string): void {
  const lines = workflowYaml.split(/\r?\n/);
  const jobIndices: { key: string; start: number }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^  (job_[a-z0-9_]+):\s*$/.exec(lines[i] ?? '');
    if (match?.[1]) {
      jobIndices.push({ key: match[1], start: i });
    }
  }
  if (jobIndices.length === 0) {
    throw new Error('WORKFLOW_MISSING_JOBS: Expected job_* definitions in workflow YAML.');
  }
  for (let j = 0; j < jobIndices.length; j += 1) {
    const entry = jobIndices[j]!;
    const end = j + 1 < jobIndices.length ? jobIndices[j + 1]!.start : lines.length;
    const jobText = lines.slice(entry.start, end).join('\n');
    const timeoutMatch = /^\s+timeout-minutes:\s*(\d+)\s*$/m.exec(jobText);
    if (!timeoutMatch?.[1]) {
      throw new Error(
        `JOB_MISSING_TIMEOUT: Job "${entry.key}" must declare an explicit timeout-minutes ceiling aligned with KV TTL preflight.`,
      );
    }
    const mins = Number(timeoutMatch[1]);
    if (!Number.isSafeInteger(mins) || mins < 1 || mins > 15) {
      throw new Error(
        `JOB_EXCESSIVE_TIMEOUT: Job "${entry.key}" timeout-minutes (${String(timeoutMatch[1])}) must be between 1 and 15 minutes.`,
      );
    }
  }
}

export function auditJobRawDiffGuard(jobBlock: string, jobKey: string): void {
  if (!jobBlock.includes('git -C harness diff --raw --no-renames')) {
    throw new Error(
      `JOB_MISSING_RAW_DIFF_GUARD: Job "${jobKey}" must validate harness changes using "git -C harness diff --raw --no-renames".`,
    );
  }
  if (!jobBlock.includes("dstMode !== '100644'") && !jobBlock.includes('dstMode !== "100644"')) {
    throw new Error(
      `JOB_MISSING_FILE_MODE_GUARD: Job "${jobKey}" must strictly require dstMode === "100644".`,
    );
  }
}

export function auditPreCheckoutWorkingDirectories(workflowYaml: string): void {
  const lines = workflowYaml.split(/\r?\n/);
  const jobIndices: { key: string; start: number }[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const match = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(lines[i] ?? '');
    if (match?.[1]) {
      jobIndices.push({ key: match[1], start: i });
    }
  }

  for (let j = 0; j < jobIndices.length; j += 1) {
    const entry = jobIndices[j]!;
    const end = j + 1 < jobIndices.length ? jobIndices[j + 1]!.start : lines.length;
    const jobLines = lines.slice(entry.start, end);

    const stepsIdx = jobLines.findIndex((l) => /^    steps:\s*$/.test(l));
    if (stepsIdx < 0) continue;

    let jobDefaultWorkingDir: string | null = null;
    let inDefaults = false;
    let inDefaultsRun = false;
    for (let i = 1; i < stepsIdx; i += 1) {
      const line = jobLines[i] ?? '';
      if (/^\s*#/.test(line) || line.trim() === '') continue;
      if (/^    defaults:\s*$/.test(line)) {
        inDefaults = true;
        inDefaultsRun = false;
        continue;
      }
      if (/^    [a-zA-Z0-9_-]+:/.test(line)) {
        inDefaults = false;
        inDefaultsRun = false;
        continue;
      }
      if (inDefaults && /^      run:\s*$/.test(line)) {
        inDefaultsRun = true;
        continue;
      }
      if (inDefaults && /^      [a-zA-Z0-9_-]+:/.test(line)) {
        inDefaultsRun = false;
        continue;
      }
      if (inDefaultsRun) {
        const wdMatch = /^        working-directory:\s*(.+?)\s*$/.exec(line);
        if (wdMatch?.[1]) {
          jobDefaultWorkingDir = wdMatch[1].replace(/^['"]|['"]$/g, '');
        }
      }
    }

    const stepStarts: number[] = [];
    for (let i = stepsIdx + 1; i < jobLines.length; i += 1) {
      if (/^      -\s+/.test(jobLines[i] ?? '')) {
        stepStarts.push(i);
      }
    }

    const checkedOutRoots = new Set<string>();
    for (let s = 0; s < stepStarts.length; s += 1) {
      const sStart = stepStarts[s]!;
      const sEnd = s + 1 < stepStarts.length ? stepStarts[s + 1]! : jobLines.length;
      const stepLines = jobLines.slice(sStart, sEnd);

      let stepName = `step_${s + 1}`;
      let usesValue: string | null = null;
      let checkoutPath: string | null = null;
      let stepWorkingDir: string | null = null;
      let hasRun = false;
      let inRunBlock = false;
      let inWithBlock = false;

      for (let k = 0; k < stepLines.length; k += 1) {
        const rawLine = stepLines[k] ?? '';
        const normalized = k === 0 ? rawLine.replace(/^      -\s+/, '        ') : rawLine;
        if (inRunBlock) {
          if (/^        [a-zA-Z0-9_-]+:/.test(normalized)) {
            inRunBlock = false;
          } else {
            continue;
          }
        }
        if (normalized.trim() === '' || /^\s*#/.test(normalized)) continue;

        const topMatch = /^        ([a-zA-Z0-9_-]+):\s*(.*)$/.exec(normalized);
        if (topMatch) {
          const [, prop, rest = ''] = topMatch;
          inWithBlock = prop === 'with';
          if (prop === 'name' && rest.trim()) {
            stepName = rest.trim().replace(/^['"]|['"]$/g, '');
          } else if (prop === 'uses' && rest.trim()) {
            usesValue = rest.trim().replace(/^['"]|['"]$/g, '');
          } else if (prop === 'working-directory' && rest.trim()) {
            stepWorkingDir = rest.trim().replace(/^['"]|['"]$/g, '');
          } else if (prop === 'run') {
            hasRun = true;
            if (rest.trim().startsWith('|') || rest.trim().startsWith('>')) {
              inRunBlock = true;
            }
          }
          continue;
        }

        if (inWithBlock) {
          const pathMatch = /^          path:\s*(.+?)\s*$/.exec(normalized);
          if (pathMatch?.[1]) {
            checkoutPath = pathMatch[1].replace(/^['"]|['"]$/g, '');
          }
        }
      }

      if (usesValue && usesValue.startsWith('actions/checkout')) {
        const root = checkoutPath ? (checkoutPath.split('/')[0] ?? '.') : '.';
        checkedOutRoots.add(root);
        continue;
      }

      if (hasRun) {
        const effectiveWd = stepWorkingDir ?? jobDefaultWorkingDir ?? '';
        if (effectiveWd && effectiveWd !== '${{ github.workspace }}') {
          const root = effectiveWd.split('/')[0] ?? '';
          if (!checkedOutRoots.has(root)) {
            throw new Error(
              `JOB_PRECHECKOUT_WORKDIR_VIOLATION: Step "${stepName}" in job "${entry.key}" runs before checkout of "${root}" with working-directory "${effectiveWd}".`,
            );
          }
        }
      }
    }
  }
}

export function auditWorkflowSecurityPolicy(workflowYaml: string): void {
  if (/\|\|\s*true\b/.test(workflowYaml)) {
    throw new Error('WORKFLOW_FAIL_OPEN_VIOLATION: Found forbidden "|| true" fail-open construct in workflow.');
  }

  auditPreCheckoutWorkingDirectories(workflowYaml);
  auditWorkflowJobTimeouts(workflowYaml);

  const jobA = extractJobBlock(workflowYaml, 'job_a_read_only_preflight');
  auditJobAKvBaselineCapture(jobA);
  if (!jobA.includes('secrets.CLOUDFLARE_READONLY_API_TOKEN')) {
    throw new Error('JOB_A_SECRET_SCOPE_VIOLATION: Job A must use dedicated secrets.CLOUDFLARE_READONLY_API_TOKEN.');
  }
  if (/^\s*environment:\s*staging\s*$/m.test(jobA)) {
    throw new Error('JOB_A_SCOPE_VIOLATION: Read-only Job A must not require staging write environment secrets.');
  }
  for (const forbiddenSecret of [
    'CLOUDFLARE_STAGING_WRITE_API_TOKEN',
    'STAGING_CREDENTIAL_ENCRYPTION_KEY',
    'STAGING_TEST_',
  ]) {
    if (jobA.includes(forbiddenSecret)) {
      throw new Error(
        `JOB_A_SECRET_LEAK_RISK: Read-only Job A must not reference mutating/provider secret "${forbiddenSecret}".`,
      );
    }
  }
  if (/wrangler\s+(deploy|secret\s+put)\b/.test(jobA)) {
    throw new Error('JOB_A_MUTATION_VIOLATION: Job A must remain strictly read-only.');
  }
  auditJobAMigrationInspectionReadOnly(jobA);

  for (const writeJob of [
    'job_b_deploy_staging',
    'job_c_admin_api_tests',
    'job_d_provider_tests',
    'job_e_d1_budget_tests',
    'job_f_post_run_lockdown',
    'job_g_recovery_cleanup',
  ]) {
    const block = extractJobBlock(workflowYaml, writeJob);
    if (!/^\s*environment:\s*staging\s*$/m.test(block)) {
      throw new Error(`MISSING_STAGING_ENV: Job "${writeJob}" must enforce "environment: staging".`);
    }
    if (!block.includes('secrets.CLOUDFLARE_STAGING_WRITE_API_TOKEN')) {
      throw new Error(
        `WRITE_TOKEN_SCOPE_VIOLATION: Job "${writeJob}" must use environment-scoped secrets.CLOUDFLARE_STAGING_WRITE_API_TOKEN.`,
      );
    }
    if (writeJob !== 'job_f_post_run_lockdown') {
      auditJobRawDiffGuard(block, writeJob);
    }
    if (writeJob !== 'job_b_deploy_staging' && block.includes('CREDENTIAL_ENCRYPTION_KEY')) {
      // Allow ONLY non-mutating comments in Job F explicitly forbidding rotation
      const nonCommentLines = block
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('#'))
        .join('\n');
      if (nonCommentLines.includes('CREDENTIAL_ENCRYPTION_KEY')) {
        throw new Error(
          `ENCRYPTION_KEY_ROTATION_VIOLATION: Job "${writeJob}" must never touch or reference CREDENTIAL_ENCRYPTION_KEY.`,
        );
      }
    }
  }

  auditJobRawDiffGuard(jobA, 'job_a_read_only_preflight');
  auditJobAMainHarnessWorkflowSync(jobA);
  const jobB = extractJobBlock(workflowYaml, 'job_b_deploy_staging');
  auditJobBKvPreflightGate(jobB);
  auditJobBAdminTokenAndRateLimitSafety(jobB);
  const jobF = extractJobBlock(workflowYaml, 'job_f_post_run_lockdown');
  auditJobFFailClosedParsingAndParity(jobF);
}
