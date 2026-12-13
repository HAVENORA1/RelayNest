import type { Env } from '../types';
import type { AdapterTestOutcome, AdapterTestResult } from '../adapters/adapter.interface';
import { resolveAdapter } from '../adapters';
import { classifyTestConnectionException } from '../adapters/normalize';
import { AccountsRepository, type AccountRow } from '../repositories/accounts.repository';
import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
import { ProvidersRepository, type ProviderRow } from '../repositories/providers.repository';
import { RoutingRepository } from '../repositories/routing.repository';
import { AlertsService } from './alerts.service';
import { invalidatePublicModelsCache } from './cache';
import { toMaskedCredentialDto, type MaskedCredentialDto } from './credential.service';
import { EncryptionService } from './encryption.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import { RelayNestError } from '../utils/errors';
import { validateProviderUrl } from '../utils/ssrf';
import { clampCooldownSeconds, nowMs } from '../utils/time';

const MAX_BACKOFF_SECONDS = 86_400;

export interface ConnectionTestResult {
  ok: boolean;
  supported: boolean;
  unsupported?: boolean;
  outcome: AdapterTestOutcome;
  latency_ms: number;
  message: string;
  provider_status?: number;
  retry_after_seconds?: number;
  account_id?: string;
  credential_id?: string;
  credential?: MaskedCredentialDto;
}

export interface ConnectionTestDeps {
  providersRepo: ProvidersRepository;
  accountsRepo: AccountsRepository;
  credentialsRepo: CredentialsRepository;
  encryptionService: EncryptionService;
  alertsService: AlertsService;
  quotaService: QuotaService;
  settingsService: SettingsService;
  routingRepo?: RoutingRepository;
  env: Env;
}

function pickPreferredEnabledCredential(creds: CredentialRow[]): CredentialRow | undefined {
  const enabled = creds.filter((c) => c.enabled === 1);
  if (enabled.length === 0) return undefined;
  enabled.sort((a, b) => {
    const aValidRank = a.health_status === 'invalid' ? 1 : 0;
    const bValidRank = b.health_status === 'invalid' ? 1 : 0;
    if (aValidRank !== bValidRank) return aValidRank - bValidRank;

    const aNull = a.last_used_at === null ? 0 : 1;
    const bNull = b.last_used_at === null ? 0 : 1;
    if (aNull !== bNull) return aNull - bNull;

    if (a.last_used_at !== null && b.last_used_at !== null && a.last_used_at !== b.last_used_at) {
      return a.last_used_at - b.last_used_at;
    }
    return a.id.localeCompare(b.id);
  });
  return enabled[0];
}

function parseExtraHeaders(jsonStr: string): Record<string, string> {
  try {
    return JSON.parse(jsonStr) as Record<string, string>;
  } catch {
    return {};
  }
}

function mapTransientErrorCode(result: AdapterTestResult, outcome: AdapterTestOutcome): string {
  if (outcome === 'timeout') return 'provider_timeout';
  if (outcome === 'network_error') return 'network_error';
  if (outcome === 'redirect') return 'unexpected_redirect';
  return (
    result.providerCode ??
    (result.providerStatus !== undefined ? `http_${result.providerStatus}` : 'test_failed')
  );
}

/**
 * Executes strict 9-case connection test resolution & single-pair health mapping across
 * POST /providers/:id/test, POST /accounts/:id/test, and POST /credentials/:id/test.
 */
export async function executeConnectionTest(
  deps: ConnectionTestDeps,
  params: {
    mode: 'provider' | 'account' | 'credential';
    provider: ProviderRow;
    explicitAccountId?: string;
    explicitCredentialId?: string;
    requestId: string;
  },
): Promise<ConnectionTestResult> {
  const { provider, explicitAccountId, explicitCredentialId, requestId, mode } = params;

  let resolvedAccount: AccountRow | null = null;
  let resolvedCredential: CredentialRow | null = null;

  if (explicitAccountId) {
    resolvedAccount = await deps.accountsRepo.findById(explicitAccountId);
    if (!resolvedAccount) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Account not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    if (resolvedAccount.provider_id !== provider.id) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Account does not belong to this provider.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'account_id',
      });
    }
  }

  if (explicitCredentialId) {
    resolvedCredential = await deps.credentialsRepo.findById(explicitCredentialId);
    if (!resolvedCredential) {
      throw new RelayNestError({
        httpStatus: 404,
        code: 'not_found',
        message: 'Credential not found.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    if (resolvedCredential.provider_id !== provider.id) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Credential does not belong to this provider.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'credential_id',
      });
    }
    // Case 8: Explicit credential belongs to a different account
    if (resolvedAccount && resolvedCredential.account_id !== resolvedAccount.id) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Credential does not belong to the specified account.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'credential_id',
      });
    }
    if (!resolvedAccount) {
      resolvedAccount = await deps.accountsRepo.findById(resolvedCredential.account_id);
      if (!resolvedAccount) {
        throw new RelayNestError({
          httpStatus: 404,
          code: 'not_found',
          message: 'Parent account not found.',
          type: 'invalid_request_error',
          retryable: false,
        });
      }
    }
  }

  const hostAllowlist = await deps.settingsService.getStringArray('security.provider_host_allowlist');
  validateProviderUrl(provider.base_url, { environment: deps.env.ENVIRONMENT, hostAllowlist });

  const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);

  // Case 9: generic_http short-circuits before enabled checks & dispatch with 0 mutations and 0 alerts
  if (provider.adapter_type === 'generic_http') {
    const unsupported = await adapter.testConnection({
      provider: {
        id: provider.id,
        name: provider.name,
        baseUrl: provider.base_url,
        authType: provider.auth_type,
        authHeaderName: provider.auth_header_name,
        requestPath: provider.request_path,
        extraHeaders: {},
        timeoutMs: provider.timeout_ms,
      },
      credential: { plaintextSecret: '' },
      requestId,
    });
    return {
      ok: false,
      supported: false,
      unsupported: true,
      outcome: unsupported.outcome ?? 'unsupported',
      latency_ms: 0,
      message: unsupported.messageSafe,
      ...(resolvedAccount ? { account_id: resolvedAccount.id } : {}),
      ...(resolvedCredential ? { credential_id: resolvedCredential.id } : {}),
      ...(mode === 'credential' && resolvedCredential
        ? { credential: toMaskedCredentialDto(resolvedCredential) }
        : {}),
    };
  }

  if (resolvedAccount && resolvedCredential) {
    // Cases 2 & 3: Explicit credential (and optional explicit account)
    // Case 5: Disabled Account -> 422
    if (resolvedAccount.enabled !== 1) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Target account is disabled.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'account_id',
      });
    }
    // Case 6: Explicit disabled credential -> 422
    if (resolvedCredential.enabled !== 1) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Target credential is disabled.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'credential_id',
      });
    }
  } else if (resolvedAccount && !resolvedCredential) {
    // Case 1: Explicit account_id only
    // Case 5: Disabled Account -> 422
    if (resolvedAccount.enabled !== 1) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Target account is disabled.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'account_id',
      });
    }
    const creds = await deps.credentialsRepo.listByAccount(resolvedAccount.id);
    // Case 7: Account without credentials -> 400
    if (creds.length === 0) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Account has no configured credentials to test.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    const picked = pickPreferredEnabledCredential(creds);
    // Case 6: Account holding only disabled credentials -> 400
    if (!picked) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Account has no enabled credential to test.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
    resolvedCredential = picked;
  } else {
    // Case 4: Provider-level test with neither account_id nor credential_id
    const accounts = (await deps.accountsRepo.listByProvider(provider.id))
      .filter((a) => a.enabled === 1)
      .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.id.localeCompare(b.id)));
    const allCreds = await deps.credentialsRepo.listByProvider(provider.id);
    const credsByAcct = new Map<string, CredentialRow[]>();
    for (const c of allCreds) {
      const list = credsByAcct.get(c.account_id) ?? [];
      list.push(c);
      credsByAcct.set(c.account_id, list);
    }

    for (const acct of accounts) {
      const picked = pickPreferredEnabledCredential(credsByAcct.get(acct.id) ?? []);
      if (picked) {
        resolvedAccount = acct;
        resolvedCredential = picked;
        break;
      }
    }
    if (!resolvedAccount || !resolvedCredential) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Provider has no enabled account with an enabled credential to test.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
  }

  const secret = await deps.encryptionService.decryptCredential(
    resolvedCredential.encrypted_secret,
    provider.id,
    resolvedCredential.id,
  );
  const extraHeaders = parseExtraHeaders(provider.extra_headers_json);

  let result: AdapterTestResult;
  try {
    result = await adapter.testConnection({
      provider: {
        id: provider.id,
        name: provider.name,
        baseUrl: provider.base_url,
        authType: provider.auth_type,
        authHeaderName: provider.auth_header_name,
        requestPath: provider.request_path,
        extraHeaders,
        timeoutMs: provider.timeout_ms,
      },
      credential: { plaintextSecret: secret },
      requestId,
    });
  } catch (err) {
    result = classifyTestConnectionException(err, 0);
  }

  if (result.supported === false || result.outcome === 'unsupported') {
    return {
      ok: false,
      supported: false,
      unsupported: true,
      outcome: 'unsupported',
      latency_ms: result.latencyMs,
      message: result.messageSafe,
      account_id: resolvedAccount.id,
      credential_id: resolvedCredential.id,
      ...(mode === 'credential' ? { credential: toMaskedCredentialDto(resolvedCredential) } : {}),
    };
  }

  const outcome: AdapterTestOutcome = result.outcome ?? (result.ok ? 'ok' : 'error');
  const now = nowMs();
  let appliedRetryAfter: number | undefined;

  if (result.ok) {
    await deps.credentialsRepo.updateHealth(resolvedCredential.id, {
      health_status: 'healthy',
      cooldown_until: null,
      consecutive_failures: 0,
      last_error_code: null,
      last_tested_at: now,
      updated_at: now,
    });
    await deps.accountsRepo.resetHealthOnSuccess(resolvedAccount.id, now, undefined, now);
    if (
      provider.health_status !== 'healthy' ||
      provider.consecutive_failures > 0 ||
      provider.circuit_open_until !== null
    ) {
      await deps.providersRepo.updateHealth(provider.id, {
        health_status: 'healthy',
        consecutive_failures: 0,
        circuit_open_until: null,
        last_error_code: null,
        last_health_check_at: now,
        updated_at: now,
      });
    }
    if (
      resolvedCredential.health_status === 'invalid' ||
      resolvedAccount.health_status === 'invalid'
    ) {
      await invalidatePublicModelsCache(deps.env.KV);
    }
  } else if (outcome === 'auth_failed' || result.credentialInvalid) {
    // Only target credential becomes 'invalid'; target account and provider stay untouched
    await deps.credentialsRepo.updateHealth(resolvedCredential.id, {
      health_status: 'invalid',
      cooldown_until: resolvedCredential.cooldown_until,
      consecutive_failures: resolvedCredential.consecutive_failures + 1,
      last_error_code: result.providerCode ?? 'provider_auth_error',
      last_tested_at: now,
      updated_at: now,
    });
    await deps.alertsService.raiseDeduped({
      type: 'credential_invalid',
      severity: 'critical',
      title: `Credential rejected by ${provider.name}`,
      detail: `Credential "${resolvedCredential.label}" (Account "${resolvedAccount.label}"): ${result.messageSafe}`,
      resourceType: 'credential',
      resourceId: resolvedCredential.id,
    });
    await invalidatePublicModelsCache(deps.env.KV);
  } else if (outcome === 'rate_limited') {
    const nextFailures = resolvedCredential.consecutive_failures + 1;
    const policy = await deps.routingRepo?.getActivePolicy().catch(() => null);
    const baseCooldownSec = policy?.cooldown_seconds ?? 60;
    const cooldownSec =
      result.retryAfterSeconds !== undefined
        ? clampCooldownSeconds(result.retryAfterSeconds)
        : Math.min(
            MAX_BACKOFF_SECONDS,
            clampCooldownSeconds(baseCooldownSec * Math.min(8, 2 ** Math.max(0, nextFailures - 1))),
          );
    appliedRetryAfter = cooldownSec;
    await deps.credentialsRepo.updateHealth(resolvedCredential.id, {
      health_status: resolvedCredential.health_status === 'invalid' ? 'invalid' : 'cooldown',
      cooldown_until: now + cooldownSec * 1000,
      consecutive_failures: nextFailures,
      last_error_code: 'rate_limited',
      last_tested_at: now,
      updated_at: now,
    });
    await deps.alertsService.raiseDeduped({
      type: 'provider_rate_limited',
      severity: 'warning',
      title: `${provider.name} credential cooling down`,
      detail: `Credential "${resolvedCredential.label}" rate-limited for ${cooldownSec}s during connection test.`,
      resourceType: 'credential',
      resourceId: resolvedCredential.id,
    });
  } else {
    // 5xx / timeout / network / redirect: target cred & target account degraded; sibling accounts/provider untouched
    const errorCode = mapTransientErrorCode(result, outcome);
    await deps.credentialsRepo.updateHealth(resolvedCredential.id, {
      health_status: resolvedCredential.health_status === 'invalid' ? 'invalid' : 'degraded',
      cooldown_until: resolvedCredential.cooldown_until,
      consecutive_failures: resolvedCredential.consecutive_failures + 1,
      last_error_code: errorCode,
      last_tested_at: now,
      updated_at: now,
    });
    await deps.accountsRepo.updateHealth(resolvedAccount.id, {
      health_status: resolvedAccount.health_status === 'invalid' ? 'invalid' : 'degraded',
      circuit_open_until: resolvedAccount.circuit_open_until,
      consecutive_failures: resolvedAccount.consecutive_failures + 1,
      last_error_code: errorCode,
      last_health_check_at: now,
      updated_at: now,
    });
  }

  if (result.quotaSnapshots && result.quotaSnapshots.length > 0) {
    await deps.quotaService.saveSnapshots(
      provider.id,
      resolvedCredential.id,
      result.quotaSnapshots,
      resolvedAccount.id,
    );
  }

  const refreshedCred =
    mode === 'credential' ? await deps.credentialsRepo.findById(resolvedCredential.id) : null;

  return {
    ok: result.ok,
    supported: true,
    outcome,
    latency_ms: result.latencyMs,
    message: result.messageSafe,
    ...(result.providerStatus !== undefined ? { provider_status: result.providerStatus } : {}),
    ...(appliedRetryAfter !== undefined ? { retry_after_seconds: appliedRetryAfter } : {}),
    account_id: resolvedAccount.id,
    credential_id: resolvedCredential.id,
    ...(refreshedCred ? { credential: toMaskedCredentialDto(refreshedCred) } : {}),
  };
}
