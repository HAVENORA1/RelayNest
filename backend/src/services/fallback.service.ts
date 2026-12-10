import type { NormalizedProviderError } from '../adapters/adapter.interface';
import { ProvidersRepository } from '../repositories/providers.repository';
import { CredentialsRepository } from '../repositories/credentials.repository';
import { RoutingPolicyRow } from '../repositories/routing.repository';
import { AlertsService } from './alerts.service';
import type { ResolvedCandidate } from './routing.service';
import { clampCooldownSeconds } from '../utils/time';
import { safeLog } from '../utils/redact';

const MAX_BACKOFF_SECONDS = 3600;

export class FallbackService {
  constructor(
    private readonly providersRepo: ProvidersRepository,
    private readonly credentialsRepo: CredentialsRepository,
    private readonly alertsService: AlertsService,
  ) {}

  async recordSuccess(candidate: ResolvedCandidate, now: number): Promise<void> {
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
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async recordFailure(
    candidate: ResolvedCandidate,
    err: NormalizedProviderError,
    policy: RoutingPolicyRow,
    now: number,
  ): Promise<void> {
    try {
      const cred = candidate.credential;
      const nextCredFailures = cred.consecutive_failures + 1;

      if (err.credentialInvalid) {
        await this.credentialsRepo.updateHealth(cred.id, {
          health_status: 'invalid',
          cooldown_until: cred.cooldown_until,
          consecutive_failures: nextCredFailures,
          last_error_code: err.providerCode ?? 'provider_auth_error',
          updated_at: now,
        });
        await this.alertsService.raiseDeduped({
          type: 'credential_invalid',
          severity: 'critical',
          title: `Credential rejected by ${candidate.member.provider_name}`,
          detail: `Credential "${cred.label}" returned auth error (${err.providerStatus ?? 401}).`,
          resourceType: 'credential',
          resourceId: cred.id,
        });
        return;
      }

      if (err.providerStatus === 429 || err.providerCode === 'rate_limited' || err.providerCode === 'RESOURCE_EXHAUSTED') {
        let cooldownSec: number;
        if (err.retryAfterSeconds !== undefined) {
          cooldownSec = clampCooldownSeconds(err.retryAfterSeconds);
        } else {
          const multiplier = Math.min(8, 2 ** Math.max(0, nextCredFailures - 1));
          cooldownSec = Math.min(MAX_BACKOFF_SECONDS, clampCooldownSeconds(policy.cooldown_seconds * multiplier));
        }
        const cooldownUntil = now + cooldownSec * 1000;

        await this.credentialsRepo.updateHealth(cred.id, {
          health_status: 'cooldown',
          cooldown_until: cooldownUntil,
          consecutive_failures: nextCredFailures,
          last_error_code: 'rate_limited',
          updated_at: now,
        });

        await this.alertsService.raiseDeduped({
          type: 'provider_rate_limited',
          severity: 'warning',
          title: `${candidate.member.provider_name} credential cooling down`,
          detail: `Credential "${cred.label}" rate-limited for ${cooldownSec}s.`,
          resourceType: 'credential',
          resourceId: cred.id,
        });
        return;
      }

      if (err.retryable) {
        // Provider outage / timeout / network failure -> update credential failures + provider circuit
        await this.credentialsRepo.updateHealth(cred.id, {
          health_status: 'degraded',
          cooldown_until: cred.cooldown_until,
          consecutive_failures: nextCredFailures,
          last_error_code: err.providerCode ?? 'provider_error',
          updated_at: now,
        });

        const result = await this.providersRepo.recordFailureAtomic(candidate.member.provider_id, {
          now,
          windowMs: policy.circuit_window_seconds * 1000,
          threshold: policy.circuit_failure_threshold,
          circuitCooldownMs: policy.circuit_cooldown_seconds * 1000,
          maxCircuitCooldownMs: MAX_BACKOFF_SECONDS * 1000,
          errorCode: err.providerCode ?? 'provider_error',
        });

        if (result?.opened_circuit) {
          const openSecs = result.circuit_open_until
            ? Math.max(1, Math.round((result.circuit_open_until - now) / 1000))
            : policy.circuit_cooldown_seconds;
          await this.alertsService.raiseDeduped({
            type: 'provider_unavailable',
            severity: 'critical',
            title: `Circuit opened for ${candidate.member.provider_name}`,
            detail: `Provider hit ${result.consecutive_failures} failures within ${policy.circuit_window_seconds}s; paused for ${openSecs}s.`,
            resourceType: 'provider',
            resourceId: candidate.member.provider_id,
          });
        }
      }
    } catch (updateErr) {
      safeLog('warn', 'health_failure_update_failed', {
        providerId: candidate.member.provider_id,
        error: updateErr instanceof Error ? updateErr.message : 'unknown',
      });
    }
  }
}
