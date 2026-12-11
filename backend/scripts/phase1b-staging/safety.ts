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
  mode: string;
  path: string;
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
  if (input.changedEntries.length === 0) {
    throw new Error('EMPTY_HARNESS_DIFF: No harness changes found relative to baseline.');
  }

  for (const entry of input.changedEntries) {
    if (entry.path.startsWith('backend/src/') || entry.path.startsWith('backend/migrations/')) {
      throw new Error(
        `FROZEN_SOURCE_VIOLATION: Runtime/migration path modified in harness diff: ${entry.path}`,
      );
    }
    if (entry.mode === '100755' || entry.mode === '120000') {
      throw new Error(
        `DISALLOWED_FILE_MODE: Unexpected executable/symlink mode (${entry.mode}) on ${entry.path}`,
      );
    }
    if (!isAllowedHarnessPath(entry.path)) {
      throw new Error(`DISALLOWED_HARNESS_PATH: Unexpected file modified/added in harness: ${entry.path}`);
    }
  }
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
  'active_reservations',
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

  const jobA = extractJobBlock(workflowYaml, 'job_a_read_only_preflight');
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
}
