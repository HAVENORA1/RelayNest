import type { Env, HealthStatus } from '../types';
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
    private readonly db?: D1Database,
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

  prepareSuccessStatements(
    candidate: ResolvedCandidate,
    now: number,
    expectedProbeToken?: string,
  ): D1PreparedStatement[] {
    const stmts: D1PreparedStatement[] = [
      this.credentialsRepo.prepareTouchLastUsedThrottledStatement(candidate.credential.id, now),
    ];

    if (
      candidate.credential.consecutive_failures > 0 ||
      candidate.credential.health_status !== 'healthy' ||
      candidate.credential.cooldown_until !== null
    ) {
      stmts.push(
        this.credentialsRepo.prepareUpdateHealthStatement(candidate.credential.id, {
          health_status: 'healthy',
          cooldown_until: null,
          consecutive_failures: 0,
          last_error_code: null,
          updated_at: now,
        }),
      );
    }

    stmts.push(this.accountsRepo.prepareTouchLastUsedThrottledStatement(candidate.account.id, now));

    const needsProvReset =
      candidate.member.provider_consecutive_failures > 0 ||
      candidate.member.provider_health_status !== 'healthy' ||
      candidate.member.circuit_open_until !== null;

    if (needsProvReset && expectedProbeToken !== undefined) {
      // Execute provider reset BEFORE clearing account probe lease so stale tokens cannot reset provider
      stmts.push(
        this.providersRepo.prepareResetHealthOnSuccessStatement(candidate.member.provider_id, now, {
          accountId: candidate.account.id,
          probeToken: expectedProbeToken,
        }),
      );
    }

    if (
      expectedProbeToken !== undefined ||
      candidate.account.consecutive_failures > 0 ||
      candidate.account.health_status !== 'healthy' ||
      candidate.account.circuit_open_until !== null
    ) {
      stmts.push(
        this.accountsRepo.prepareResetHealthOnSuccessStatement(
          candidate.account.id,
          now,
          expectedProbeToken,
        ),
      );
    }

    if (needsProvReset && expectedProbeToken === undefined) {
      stmts.push(
        this.providersRepo.prepareResetHealthOnSuccessStatement(candidate.member.provider_id, now),
      );
    }

    return stmts;
  }

  async recordSuccess(
    candidate: ResolvedCandidate,
    now: number,
    expectedProbeToken?: string,
  ): Promise<void> {
    try {
      const stmts = this.prepareSuccessStatements(candidate, now, expectedProbeToken);
      if (this.db && stmts.length > 0) {
        await this.db.batch(stmts);
        return;
      }
      for (const stmt of stmts) {
        await stmt.run();
      }
    } catch (err) {
      safeLog('warn', 'health_success_update_failed', {
        providerId: candidate.member.provider_id,
        accountId: candidate.account.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  private async runHealthPlusBestEffortUsageBatch(
    healthStmts: D1PreparedStatement[],
    usageStmts: D1PreparedStatement[],
    meta: { requestId?: string; attemptNo?: number },
  ): Promise<void> {
    const db = this.db ?? this.env?.DB;
    if (!db) {
      for (const s of healthStmts) await s.run();
      if (usageStmts.length > 0) {
        try {
          for (const u of usageStmts) await u.run();
        } catch (err) {
          safeLog('warn', 'usage_attempt_write_failed', {
            requestId: meta.requestId,
            attemptNo: meta.attemptNo,
            error: err instanceof Error ? err.message : 'unknown',
          });
        }
      }
      return;
    }

    const combined = [...healthStmts, ...usageStmts];
    if (combined.length === 0) return;

    try {
      await db.batch(combined);
    } catch (combinedErr) {
      if (usageStmts.length === 0) {
        throw combinedErr;
      }
      // Best-effort usage failed -> replay health statements cleanly and record usage failure log
      if (healthStmts.length > 0) {
        await db.batch(healthStmts);
      }
      safeLog('warn', 'usage_attempt_write_failed', {
        requestId: meta.requestId,
        attemptNo: meta.attemptNo,
        error: combinedErr instanceof Error ? combinedErr.message : 'unknown',
      });
    }
  }

  async recordFailure(
    candidate: ResolvedCandidate,
    err: NormalizedProviderError,
    policy: RoutingPolicyRow,
    now: number,
    expectedProbeToken?: string,
    extraUsage?: { stmts: D1PreparedStatement[]; requestId?: string; attemptNo?: number },
  ): Promise<void> {
    const usageStmts = extraUsage?.stmts ?? [];
    const meta = { requestId: extraUsage?.requestId, attemptNo: extraUsage?.attemptNo };

    try {
      const cred = candidate.credential;
      const nextCredFailures = cred.consecutive_failures + 1;

      if (err.credentialInvalid) {
        // 401/403: mark ONLY this credential invalid; release half-open lease (if held); leave Account & Provider untouched
        const healthStmts: D1PreparedStatement[] = [
          this.credentialsRepo.prepareUpdateHealthStatement(cred.id, {
            health_status: 'invalid',
            cooldown_until: cred.cooldown_until,
            consecutive_failures: nextCredFailures,
            last_error_code: err.providerCode ?? 'provider_auth_error',
            updated_at: now,
          }),
        ];
        if (expectedProbeToken) {
          healthStmts.push(
            this.accountsRepo.prepareReleaseHalfOpenProbeLeaseStatement(
              candidate.account.id,
              expectedProbeToken,
              now,
            ),
          );
        }
        healthStmts.push(
          this.alertsService.prepareRaiseDedupedStatement(
            {
              type: 'credential_invalid',
              severity: 'critical',
              title: `Credential rejected by ${candidate.member.provider_name}`,
              detail: `Credential "${cred.label}" (Account "${candidate.account.label}") returned auth error (${err.providerStatus ?? 401}).`,
              resourceType: 'credential',
              resourceId: cred.id,
            },
            now,
          ),
        );
        await this.runHealthPlusBestEffortUsageBatch(healthStmts, usageStmts, meta);
        await invalidatePublicModelsCache(this.env?.KV);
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

        const healthStmts: D1PreparedStatement[] = [
          this.credentialsRepo.prepareUpdateHealthStatement(cred.id, {
            health_status: 'cooldown',
            cooldown_until: cooldownUntil,
            consecutive_failures: nextCredFailures,
            last_error_code: 'rate_limited',
            updated_at: now,
          }),
        ];
        if (expectedProbeToken) {
          healthStmts.push(
            this.accountsRepo.prepareReleaseHalfOpenProbeLeaseStatement(
              candidate.account.id,
              expectedProbeToken,
              now,
            ),
          );
        }
        healthStmts.push(
          this.alertsService.prepareRaiseDedupedStatement(
            {
              type: 'provider_rate_limited',
              severity: 'warning',
              title: `${candidate.member.provider_name} credential cooling down`,
              detail: `Credential "${cred.label}" (Account "${candidate.account.label}") rate-limited for ${cooldownSec}s.`,
              resourceType: 'credential',
              resourceId: cred.id,
            },
            now,
          ),
        );
        await this.runHealthPlusBestEffortUsageBatch(healthStmts, usageStmts, meta);
        return;
      }

      if (!err.retryable) {
        const healthStmts: D1PreparedStatement[] = expectedProbeToken
          ? [
              this.accountsRepo.prepareReleaseHalfOpenProbeLeaseStatement(
                candidate.account.id,
                expectedProbeToken,
                now,
              ),
            ]
          : [];
        await this.runHealthPlusBestEffortUsageBatch(healthStmts, usageStmts, meta);
        return;
      }

      // 5xx / timeout / network outage: Batch 1 ([credUpdate, acctFailure, circuitCounts])
      const errorCode = err.providerCode ?? 'provider_error';
      const circuitCooldownMs = policy.circuit_cooldown_seconds * 1000;
      const maxCircuitCooldownMs = MAX_BACKOFF_SECONDS * 1000;
      const credStmt = this.credentialsRepo.prepareUpdateHealthStatement(cred.id, {
        health_status: 'degraded',
        cooldown_until: cred.cooldown_until,
        consecutive_failures: nextCredFailures,
        last_error_code: errorCode,
        updated_at: now,
      });
      const acctStmt = expectedProbeToken
        ? this.accountsRepo.prepareRecordHalfOpenFailureAtomicStatement(
            candidate.account.id,
            expectedProbeToken,
            { now, circuitCooldownMs, maxCircuitCooldownMs, errorCode },
          )
        : this.accountsRepo.prepareRecordFailureAtomicStatement(candidate.account.id, {
            now,
            windowMs: policy.circuit_window_seconds * 1000,
            threshold: policy.circuit_failure_threshold,
            circuitCooldownMs,
            maxCircuitCooldownMs,
            errorCode,
          });
      const countsStmt = this.accountsRepo.prepareCircuitCapableCountsStatement(
        candidate.member.provider_id,
        candidate.account.id,
        now,
      );

      let acctRow:
        | { consecutive_failures: number; circuit_open_until: number | null; health_status: HealthStatus }
        | undefined;
      let countsRow: { total_capable: number; intact_siblings: number } | undefined;

      if (this.db) {
        const b1 = await this.db.batch([credStmt, acctStmt, countsStmt]);
        acctRow = b1[1]?.results?.[0] as typeof acctRow;
        countsRow = b1[2]?.results?.[0] as typeof countsRow;
      } else {
        await credStmt.run();
        acctRow = (await acctStmt.first()) ?? undefined;
        countsRow = (await countsStmt.first()) ?? undefined;
      }

      if (!acctRow) {
        await this.runHealthPlusBestEffortUsageBatch([], usageStmts, meta);
        return;
      }

      const openedCircuit = acctRow.health_status === 'cooldown';
      const acctCircuitOpenUntil =
        acctRow.circuit_open_until !== null ? Number(acctRow.circuit_open_until) : null;
      const totalCapable = Number(countsRow?.total_capable ?? 0);
      const intactSiblings = Number(countsRow?.intact_siblings ?? 0);

      // Batch 2 ([conditional alerts + provider escalation + extraUsage])
      const healthStmts: D1PreparedStatement[] = [];
      if (openedCircuit) {
        const acctOpenSecs = acctCircuitOpenUntil
          ? Math.max(1, Math.round((acctCircuitOpenUntil - now) / 1000))
          : policy.circuit_cooldown_seconds;
        healthStmts.push(
          this.alertsService.prepareRaiseDedupedStatement(
            {
              type: 'account_unavailable',
              severity: 'critical',
              title: `Account circuit opened for ${candidate.member.provider_name} (${candidate.account.label})`,
              detail: `Account "${candidate.account.label}" hit ${Number(acctRow.consecutive_failures)} failures; paused for ${acctOpenSecs}s.`,
              resourceType: 'account',
              resourceId: candidate.account.id,
            },
            now,
          ),
        );
      }

      if (totalCapable <= 1) {
        healthStmts.push(
          this.providersRepo.prepareRecordFailureAtomicStatement(candidate.member.provider_id, {
            now,
            windowMs: policy.circuit_window_seconds * 1000,
            threshold: policy.circuit_failure_threshold,
            circuitCooldownMs,
            maxCircuitCooldownMs,
            errorCode,
          }),
        );
        healthStmts.push(
          this.alertsService.prepareRaiseDedupedStatement(
            {
              type: 'provider_unavailable',
              severity: 'critical',
              title: `Circuit opened for ${candidate.member.provider_name}`,
              detail: `Provider hit circuit failure threshold (${policy.circuit_failure_threshold}) within ${policy.circuit_window_seconds}s.`,
              resourceType: 'provider',
              resourceId: candidate.member.provider_id,
              requireProviderCooldown: { providerId: candidate.member.provider_id, now },
            },
            now,
          ),
        );
      } else if (openedCircuit && intactSiblings === 0) {
        const fallbackOpenUntil =
          acctCircuitOpenUntil ?? now + Math.min(maxCircuitCooldownMs, circuitCooldownMs);
        healthStmts.push(
          this.providersRepo.prepareOpenCircuitOnAllAccountsOutageStatement(
            candidate.member.provider_id,
            {
              now,
              fallbackCircuitOpenUntil: fallbackOpenUntil,
              openAccountCount: totalCapable,
              errorCode,
              requireZeroIntactSiblings: true,
            },
          ),
        );
        healthStmts.push(
          this.alertsService.prepareRaiseDedupedStatement(
            {
              type: 'provider_unavailable',
              severity: 'critical',
              title: `Circuit opened for ${candidate.member.provider_name} (all accounts unavailable)`,
              detail: `All ${totalCapable} circuit-capable accounts for ${candidate.member.provider_name} have open circuits.`,
              resourceType: 'provider',
              resourceId: candidate.member.provider_id,
              requireProviderCooldown: { providerId: candidate.member.provider_id, now },
            },
            now,
          ),
        );
      }

      await this.runHealthPlusBestEffortUsageBatch(healthStmts, usageStmts, meta);
    } catch (updateErr) {
      safeLog('warn', 'health_failure_update_failed', {
        providerId: candidate.member.provider_id,
        accountId: candidate.account.id,
        error: updateErr instanceof Error ? updateErr.message : 'unknown',
      });
    }
  }
}
