import type { Env } from '../types';
import type { NormalizedProviderError } from '../adapters/adapter.interface';
import { ProvidersRepository } from '../repositories/providers.repository';
import { AccountsRepository } from '../repositories/accounts.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import type { RoutingPolicyRow } from '../repositories/routing.repository';
import { AlertsService } from './alerts.service';
import { invalidatePublicModelsCache } from './cache';
import type { ResolvedCandidate } from './routing.service';
import { clampCooldownSeconds } from '../utils/time';
import { safeLog } from '../utils/redact';

const MAX_BACKOFF_SECONDS = 3600;

export class FallbackService {
  constructor(
    private readonly providersRepo: ProvidersRepository,
    private readonly accountsRepo: AccountsRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly alertsService: AlertsService,
    private readonly env?: Env,
  ) {}

  async releaseHalfOpenProbeLease(accountId: string, probeToken: string, now: number): Promise<void> {
    try {
      await this.accountsRepo.releaseHalfOpenProbeLease(accountId, probeToken, now);
    } catch (err) {
      safeLog('warn', 'release_half_open_lease_failed', {
        accountId,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async recordSuccess(
    candidate: ResolvedCandidate,
    now: number,
    expectedProbeToken?: string,
  ): Promise<void> {
    try {
      await this.credentialsRepo.touchLastUsedThrottled(candidate.credential.id, now);
      if (
        candidate.credential.consecutive_failures > 0 ||
        candidate.credential.health_status !== 'healthy' ||
        candidate.credential.cooldown_until !== null
      ) {
        await this.credentialsRepo.updateHealth(candidate.credential.id, {
          health_status: 'healthy',
          cooldown_until: null,
          consecutive_failures: 0,
          last_error_code: null,
          updated_at: now,
        });
      }

      await this.accountsRepo.touchLastUsedThrottled(candidate.account.id, now);

      let accountResetApplied = true;
      if (
        expectedProbeToken !== undefined ||
        candidate.account.consecutive_failures > 0 ||
        candidate.account.health_status !== 'healthy' ||
        candidate.account.circuit_open_until !== null
      ) {
        accountResetApplied = await this.accountsRepo.resetHealthOnSuccess(
          candidate.account.id,
          now,
          expectedProbeToken,
        );
      }

      // Stale expired probe token must not overwrite newer owner or prematurely clear provider state
      if (expectedProbeToken !== undefined && !accountResetApplied) {
        return;
      }

      if (
        candidate.member.provider_consecutive_failures > 0 ||
        candidate.member.provider_health_status !== 'healthy' ||
        candidate.member.circuit_open_until !== null
      ) {
        await this.providersRepo.resetHealthOnSuccess(candidate.member.provider_id, now);
      }
    } catch (err) {
      safeLog('warn', 'health_success_update_failed', {
        providerId: candidate.member.provider_id,
        accountId: candidate.account.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async recordFailure(
    candidate: ResolvedCandidate,
    err: NormalizedProviderError,
    policy: RoutingPolicyRow,
    now: number,
    expectedProbeToken?: string,
  ): Promise<void> {
    try {
      const cred = candidate.credential;
      const nextCredFailures = cred.consecutive_failures + 1;

      if (err.credentialInvalid) {
        // 401/403: mark ONLY this credential invalid; release half-open lease (if held); leave Account & Provider untouched
        await this.credentialsRepo.updateHealth(cred.id, {
          health_status: 'invalid',
          cooldown_until: cred.cooldown_until,
          consecutive_failures: nextCredFailures,
          last_error_code: err.providerCode ?? 'provider_auth_error',
          updated_at: now,
        });
        if (expectedProbeToken) {
          await this.accountsRepo.releaseHalfOpenProbeLease(candidate.account.id, expectedProbeToken, now);
        }
        await invalidatePublicModelsCache(this.env?.KV);
        await this.alertsService.raiseDeduped({
          type: 'credential_invalid',
          severity: 'critical',
          title: `Credential rejected by ${candidate.member.provider_name}`,
          detail: `Credential "${cred.label}" (Account "${candidate.account.label}") returned auth error (${err.providerStatus ?? 401}).`,
          resourceType: 'credential',
          resourceId: cred.id,
        });
        return;
      }

      if (
        err.providerStatus === 429 ||
        err.providerCode === 'rate_limited' ||
        err.providerCode === 'RESOURCE_EXHAUSTED'
      ) {
        // 429: cooldown ONLY this credential; release half-open lease (if held); NEVER open Account or Provider circuit
        let cooldownSec: number;
        if (err.retryAfterSeconds !== undefined) {
          cooldownSec = clampCooldownSeconds(err.retryAfterSeconds);
        } else {
          const multiplier = Math.min(8, 2 ** Math.max(0, nextCredFailures - 1));
          cooldownSec = Math.min(
            MAX_BACKOFF_SECONDS,
            clampCooldownSeconds(policy.cooldown_seconds * multiplier),
          );
        }
        const cooldownUntil = now + cooldownSec * 1000;

        await this.credentialsRepo.updateHealth(cred.id, {
          health_status: 'cooldown',
          cooldown_until: cooldownUntil,
          consecutive_failures: nextCredFailures,
          last_error_code: 'rate_limited',
          updated_at: now,
        });
        if (expectedProbeToken) {
          await this.accountsRepo.releaseHalfOpenProbeLease(candidate.account.id, expectedProbeToken, now);
        }

        await this.alertsService.raiseDeduped({
          type: 'provider_rate_limited',
          severity: 'warning',
          title: `${candidate.member.provider_name} credential cooling down`,
          detail: `Credential "${cred.label}" (Account "${candidate.account.label}") rate-limited for ${cooldownSec}s.`,
          resourceType: 'credential',
          resourceId: cred.id,
        });
        return;
      }

      if (!err.retryable) {
        if (expectedProbeToken) {
          await this.accountsRepo.releaseHalfOpenProbeLease(candidate.account.id, expectedProbeToken, now);
        }
        return;
      }

      // 5xx / timeout / network outage: update credential degraded -> Account circuit -> conditional Provider escalation
      const errorCode = err.providerCode ?? 'provider_error';
      await this.credentialsRepo.updateHealth(cred.id, {
        health_status: 'degraded',
        cooldown_until: cred.cooldown_until,
        consecutive_failures: nextCredFailures,
        last_error_code: errorCode,
        updated_at: now,
      });

      const circuitCooldownMs = policy.circuit_cooldown_seconds * 1000;
      const maxCircuitCooldownMs = MAX_BACKOFF_SECONDS * 1000;

      const acctResult = expectedProbeToken
        ? await this.accountsRepo.recordHalfOpenFailureAtomic(candidate.account.id, expectedProbeToken, {
            now,
            circuitCooldownMs,
            maxCircuitCooldownMs,
            errorCode,
          })
        : await this.accountsRepo.recordFailureAtomic(candidate.account.id, {
            now,
            windowMs: policy.circuit_window_seconds * 1000,
            threshold: policy.circuit_failure_threshold,
            circuitCooldownMs,
            maxCircuitCooldownMs,
            errorCode,
          });

      if (!acctResult) {
        return;
      }

      if (acctResult.opened_circuit) {
        const acctOpenSecs = acctResult.circuit_open_until
          ? Math.max(1, Math.round((acctResult.circuit_open_until - now) / 1000))
          : policy.circuit_cooldown_seconds;
        await this.alertsService.raiseDeduped({
          type: 'account_unavailable',
          severity: 'critical',
          title: `Account circuit opened for ${candidate.member.provider_name} (${candidate.account.label})`,
          detail: `Account "${candidate.account.label}" hit ${acctResult.consecutive_failures} failures; paused for ${acctOpenSecs}s.`,
          resourceType: 'account',
          resourceId: candidate.account.id,
        });
      }

      const { totalCapable, intactSiblings } = await this.accountsRepo.getCircuitCapableCounts(
        candidate.member.provider_id,
        candidate.account.id,
        now,
      );

      if (totalCapable <= 1) {
        // Single-account provider mirrors failure progression into providers table
        const provResult = await this.providersRepo.recordFailureAtomic(candidate.member.provider_id, {
          now,
          windowMs: policy.circuit_window_seconds * 1000,
          threshold: policy.circuit_failure_threshold,
          circuitCooldownMs,
          maxCircuitCooldownMs,
          errorCode,
        });
        if (provResult?.opened_circuit) {
          const openSecs = provResult.circuit_open_until
            ? Math.max(1, Math.round((provResult.circuit_open_until - now) / 1000))
            : policy.circuit_cooldown_seconds;
          await this.alertsService.raiseDeduped({
            type: 'provider_unavailable',
            severity: 'critical',
            title: `Circuit opened for ${candidate.member.provider_name}`,
            detail: `Provider hit ${provResult.consecutive_failures} failures within ${policy.circuit_window_seconds}s; paused for ${openSecs}s.`,
            resourceType: 'provider',
            resourceId: candidate.member.provider_id,
          });
        }
      } else if (acctResult.opened_circuit && intactSiblings === 0) {
        // Multi-account escalation ONLY when ALL circuit-capable enabled accounts now have open circuits
        const fallbackOpenUntil =
          acctResult.circuit_open_until ??
          now + Math.min(maxCircuitCooldownMs, circuitCooldownMs);
        const escalated = await this.providersRepo.openCircuitOnAllAccountsOutage(
          candidate.member.provider_id,
          {
            now,
            fallbackCircuitOpenUntil: fallbackOpenUntil,
            openAccountCount: totalCapable,
            errorCode,
          },
        );
        if (escalated) {
          await this.alertsService.raiseDeduped({
            type: 'provider_unavailable',
            severity: 'critical',
            title: `Circuit opened for ${candidate.member.provider_name} (all accounts unavailable)`,
            detail: `All ${totalCapable} circuit-capable accounts for ${candidate.member.provider_name} have open circuits.`,
            resourceType: 'provider',
            resourceId: candidate.member.provider_id,
          });
        }
      }
    } catch (updateErr) {
      safeLog('warn', 'health_failure_update_failed', {
        providerId: candidate.member.provider_id,
        accountId: candidate.account.id,
        error: updateErr instanceof Error ? updateErr.message : 'unknown',
      });
    }
  }
}
