import {
  WriteBudgetRepository,
  type WriteBudgetDailyRow,
} from '../repositories/write-budget.repository';
import { UsageRepository } from '../repositories/usage.repository';
import { SettingsService } from './settings.service';
import type { AlertsService } from './alerts.service';
import {
  computeGatewayWorstCaseReservation,
  computeMaxHeartbeatWrites,
  deriveGuardStage,
  estimatePhysicalWritesForStatement,
  type WriteAccountingSnapshot,
  type WriteGuardStage,
} from '../utils/d1-write-accounting';
import { TrackedD1Database } from '../utils/tracked-d1';
import { RelayNestError } from '../utils/errors';
import { safeLog } from '../utils/redact';
import { dayWindowStart, nowMs, secondsUntilWindowEnd, utcDateString } from '../utils/time';

export const DEFAULT_FREE_D1_ROWS_WRITTEN_PER_DAY = 100_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_STREAM_LEASE_EXTENSION_MS = 90_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
export const DEFAULT_HEARTBEAT_MAX_CONSECUTIVE_FAILURES = 2;
export const HEARTBEAT_PHYSICAL_WRITE_COST = 2; // UPDATE d1_write_reservations (table + idx_d1_write_reservations_recover)
export const RECONCILE_PHYSICAL_WRITE_COST = 3; // UPDATE d1_write_budget_daily (1) + UPDATE d1_write_reservations (2)
export const RECOVERY_PHYSICAL_WRITE_COST = 3; // UPDATE d1_write_budget_daily (1) + UPDATE d1_write_reservations (2)

export type ReservationLossReason = 'reservation_lost' | 'heartbeat_failed' | 'heartbeat_timeout';

export interface WriteBudgetReservationHandle {
  enabled: boolean;
  reservationId: string;
  requestId: string;
  utcDate: string;
  reservedWrites: number;
  dailyLimit: number;
  stage: WriteGuardStage;
  isStreaming: boolean;
  expiresAt: number;
  baselineSnapshot: WriteAccountingSnapshot;
  reserveReportedMetaWrites: number;
  reserveEstimatedWrites: number;
  reconciled: boolean;
  handedOffToStream: boolean;
  heartbeatIntervalMs: number;
  leaseExtensionMs: number;
}

export interface StreamHeartbeatController {
  start(): Promise<void>;
  stop(): Promise<void>;
  isLost(): boolean;
  getLossReason(): ReservationLossReason | null;
}

export class WriteBudgetService {
  constructor(
    private readonly budgetRepo: WriteBudgetRepository,
    private readonly usageRepo: UsageRepository,
    private readonly settingsService: SettingsService,
    private readonly alertsService?: AlertsService,
  ) {}

  async isGuardEnabled(): Promise<boolean> {
    return this.settingsService.getBoolean('security.d1_write_guard_enabled', false);
  }

  async getConfiguredDailyLimit(): Promise<number> {
    const all = await this.settingsService.getAll();
    const d1Plan = all['plan.d1'] as { rows_written_per_day?: number } | undefined;
    return typeof d1Plan?.rows_written_per_day === 'number' && d1Plan.rows_written_per_day > 0
      ? d1Plan.rows_written_per_day
      : DEFAULT_FREE_D1_ROWS_WRITTEN_PER_DAY;
  }

  async getBudgetStatus(now = nowMs()): Promise<{
    guardEnabled: boolean;
    utcDate: string;
    dailyLimit: number;
    reservedWrites: number;
    observedWrites: number;
    estimatedWrites: number;
    effectiveUsed: number;
    remainingBudget: number;
    stage: WriteGuardStage;
  }> {
    const guardEnabled = await this.isGuardEnabled();
    const dailyLimit = await this.getConfiguredDailyLimit();
    const utcDate = utcDateString(now);
    const row = await this.budgetRepo.getDailyStatus(utcDate);
    const fallbackFloor = await this.computeLegacySeedFloor(now, utcDate);

    const reservedWrites = row?.reserved_writes ?? 0;
    const observedWrites = row?.observed_writes ?? 0;
    const estimatedWrites = Math.max(row?.estimated_writes ?? 0, fallbackFloor);
    const effectiveUsed = Math.max(observedWrites, estimatedWrites) + reservedWrites;

    return {
      guardEnabled,
      utcDate,
      dailyLimit,
      reservedWrites,
      observedWrites,
      estimatedWrites,
      effectiveUsed,
      remainingBudget: Math.max(0, dailyLimit - effectiveUsed),
      stage: deriveGuardStage(effectiveUsed, dailyLimit),
    };
  }

  /**
   * Used by QuotaService & CronService to decide whether optional telemetry should be shed.
   * Fail-safe: returns true if D1 budget read fails while guard is enabled.
   */
  async shouldShedTelemetry(now = nowMs()): Promise<boolean> {
    let guardEnabled = false;
    try {
      guardEnabled = await this.isGuardEnabled();
      if (!guardEnabled) return false;
      const status = await this.getBudgetStatus(now);
      if (status.effectiveUsed >= status.dailyLimit * 0.75) {
        if (this.alertsService && status.effectiveUsed < status.dailyLimit * 0.98) {
          await this.alertsService.raiseDeduped({
            type: 'hosting_threshold',
            severity: status.stage >= 95 ? 'emergency' : status.stage >= 85 ? 'critical' : 'warning',
            title: 'D1 write guard activated (shedding non-critical telemetry)',
            detail: `Effective D1 writes (${status.effectiveUsed}) reached stage ${status.stage}% of configured daily limit (${status.dailyLimit}).`,
            resourceType: 'd1',
            resourceId: 'relaynest-db',
          });
        }
        return true;
      }
      return false;
    } catch (err) {
      safeLog('warn', 'd1_write_guard_shed_check_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      // Fail safely: if guard was enabled and D1 read failed, shed optional telemetry
      return guardEnabled;
    }
  }

  /**
   * Reserves worst-case physical write budget atomically before Gateway execution.
   * When `security.d1_write_guard_enabled` is true, transient D1 accounting failures
   * fail closed with 503 rather than assuming budget is available.
   */
  async beginGatewayReservation(input: {
    requestId: string;
    isStreaming: boolean;
    maxAttempts: number;
    overallTimeoutMs: number;
    streamMaxDurationMs: number;
    heartbeatIntervalMs?: number;
    trackedDb: TrackedD1Database;
    now?: number;
  }): Promise<WriteBudgetReservationHandle> {
    const now = input.now ?? nowMs();
    const utcDate = utcDateString(now);

    let guardEnabled: boolean;
    try {
      guardEnabled = await this.isGuardEnabled();
    } catch (err) {
      safeLog('error', 'd1_write_guard_settings_unavailable', {
        requestId: input.requestId,
        error: err instanceof Error ? err.message : 'unknown',
      });
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'D1 write-budget guard configuration is temporarily unavailable.',
        type: 'api_error',
        retryable: true,
        retryAfterSeconds: 5,
      });
    }

    if (!guardEnabled) {
      return {
        enabled: false,
        reservationId: '',
        requestId: input.requestId,
        utcDate,
        reservedWrites: 0,
        dailyLimit: DEFAULT_FREE_D1_ROWS_WRITTEN_PER_DAY,
        stage: 0,
        isStreaming: input.isStreaming,
        expiresAt: now,
        baselineSnapshot: input.trackedDb.getSnapshot(),
        reserveReportedMetaWrites: 0,
        reserveEstimatedWrites: 0,
        reconciled: true,
        handedOffToStream: false,
        heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
        leaseExtensionMs: DEFAULT_STREAM_LEASE_EXTENSION_MS,
      };
    }

    try {
      const dailyLimit = await this.getConfiguredDailyLimit();
      let existingDaily = await this.budgetRepo.getDailyStatus(utcDate);

      // Opportunistically recover any abandoned/expired leases without touching active ones
      if ((existingDaily?.reserved_writes ?? 0) > 0) {
        await this.recoverExpiredReservations(now, 5);
        existingDaily = await this.budgetRepo.getDailyStatus(utcDate);
      }

      const seedBaseline = existingDaily ? 0 : await this.computeLegacySeedFloor(now, utcDate);
      const currentUsed = existingDaily
        ? Math.max(existingDaily.observed_writes, existingDaily.estimated_writes) +
          existingDaily.reserved_writes
        : seedBaseline;

      const stage = deriveGuardStage(currentUsed, dailyLimit);
      const hardStopCap = Math.floor(dailyLimit * 0.995);

      if (currentUsed >= hardStopCap) {
        safeLog('error', 'd1_daily_write_budget_exhausted', {
          requestId: input.requestId,
          utcDate,
          currentUsed,
          dailyLimit,
          hardStopCap,
        });
        throw new RelayNestError({
          httpStatus: 503,
          code: 'service_unavailable',
          message: 'Daily D1 write budget safeguard limit reached.',
          type: 'api_error',
          retryable: true,
          retryAfterSeconds: secondsUntilWindowEnd(now, dayWindowStart(now), 86_400_000),
        });
      }

      const heartbeatIntervalMs = input.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
      const leaseExtensionMs = Math.max(DEFAULT_STREAM_LEASE_EXTENSION_MS, heartbeatIntervalMs + 30_000);
      const reserveAmount = computeGatewayWorstCaseReservation({
        maxAttempts: input.maxAttempts,
        stage,
        isStreaming: input.isStreaming,
        streamMaxDurationMs: input.streamMaxDurationMs,
        heartbeatIntervalMs,
        accountsSchemaActive: true,
      });

      const initialLeaseMs = input.isStreaming
        ? Math.max(input.overallTimeoutMs + 30_000, leaseExtensionMs)
        : Math.max(input.overallTimeoutMs + 30_000, 60_000);
      const expiresAt = now + initialLeaseMs;
      const reservationId = `rsv_${crypto.randomUUID()}`;

      const preReserveSnap = input.trackedDb.getSnapshot();
      const res = await this.budgetRepo.reserveAtomic({
        reservationId,
        requestId: input.requestId,
        utcDate,
        reserveAmount,
        isStreaming: input.isStreaming,
        expiresAt,
        dailyLimit,
        hardStopCap,
        seedBaselineWrites: seedBaseline,
        now,
      });
      const postReserveSnap = input.trackedDb.getSnapshot();

      if (!res.accepted) {
        safeLog('error', 'd1_daily_write_budget_exhausted_concurrent', {
          requestId: input.requestId,
          utcDate,
          reserveAmount,
          hardStopCap,
          daily: res.daily,
        });
        throw new RelayNestError({
          httpStatus: 503,
          code: 'service_unavailable',
          message: 'Daily D1 write budget safeguard limit reached under concurrent load.',
          type: 'api_error',
          retryable: true,
          retryAfterSeconds: secondsUntilWindowEnd(now, dayWindowStart(now), 86_400_000),
        });
      }

      // Compute updated stage strictly after atomic reservation
      const newEffectiveUsed = res.daily
        ? Math.max(res.daily.observed_writes, res.daily.estimated_writes) + res.daily.reserved_writes
        : currentUsed + reserveAmount;
      const activeStage = deriveGuardStage(newEffectiveUsed, dailyLimit);

      if (res.claimedStageAlert > 0 && this.alertsService && activeStage < 98) {
        const severity =
          res.claimedStageAlert >= 95
            ? 'emergency'
            : res.claimedStageAlert >= 85
              ? 'critical'
              : 'warning';
        await this.alertsService
          .raiseDeduped({
            type: 'hosting_threshold',
            severity,
            title: `D1 write guard crossed ${res.claimedStageAlert}% (${utcDate})`,
            detail: `Effective D1 writes (${newEffectiveUsed}) crossed ${res.claimedStageAlert}% of daily limit (${dailyLimit}).`,
            resourceType: 'd1',
            resourceId: 'relaynest-db',
          })
          .catch(() => {});
      }

      const reserveDiff = input.trackedDb.diffSince(preReserveSnap);
      return {
        enabled: true,
        reservationId,
        requestId: input.requestId,
        utcDate,
        reservedWrites: reserveAmount,
        dailyLimit,
        stage: activeStage,
        isStreaming: input.isStreaming,
        expiresAt,
        baselineSnapshot: postReserveSnap,
        reserveReportedMetaWrites: Math.max(res.metaRowsWritten, reserveDiff.reportedMetaRowsWritten),
        reserveEstimatedWrites: Math.max(reserveDiff.estimatedPhysicalWrites, existingDaily ? 4 : 5),
        reconciled: false,
        handedOffToStream: false,
        heartbeatIntervalMs,
        leaseExtensionMs,
      };
    } catch (err) {
      if (err instanceof RelayNestError) {
        throw err;
      }
      safeLog('error', 'd1_write_guard_reserve_failed', {
        requestId: input.requestId,
        error: err instanceof Error ? err.message : 'unknown',
      });
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'D1 write-budget accounting store is temporarily unavailable.',
        type: 'api_error',
        retryable: true,
        retryAfterSeconds: 5,
      });
    }
  }

  async upgradeToStreaming(
    handle: WriteBudgetReservationHandle,
    streamMaxDurationMs: number,
  ): Promise<void> {
    if (!handle.enabled || handle.reconciled || handle.isStreaming) return;
    const now = nowMs();
    const additionalReserve = computeMaxHeartbeatWrites(
      streamMaxDurationMs,
      handle.heartbeatIntervalMs,
    );
    const hardStopCap = Math.floor(handle.dailyLimit * 0.995);
    const nextExpiresAt = Math.max(handle.expiresAt, now + handle.leaseExtensionMs);

    const ok = await this.budgetRepo.upgradeReservationToStreaming({
      reservationId: handle.reservationId,
      utcDate: handle.utcDate,
      prevReservedWrites: handle.reservedWrites,
      additionalReserve,
      nextExpiresAt,
      hardStopCap,
      now,
    });
    if (!ok) {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Daily D1 write budget safeguard limit reached for streaming request.',
        type: 'api_error',
        retryable: true,
        retryAfterSeconds: secondsUntilWindowEnd(now, dayWindowStart(now), 86_400_000),
      });
    }
    handle.isStreaming = true;
    handle.reservedWrites += additionalReserve;
    handle.expiresAt = nextExpiresAt;
  }

  /**
   * Extends the reservation lease while a long-running SSE stream is actively executing.
   * Uses serialized single-flight timeouts (never overlapping DB calls) and notifies
   * `onLostReservation` on startup failure, prolonged D1 outage, timeout, or lost lease.
   */
  createStreamHeartbeatController(
    handle: WriteBudgetReservationHandle,
    options?: {
      intervalMs?: number;
      leaseExtensionMs?: number;
      heartbeatTimeoutMs?: number;
      maxConsecutiveFailures?: number;
      onLostReservation?: (reason: ReservationLossReason) => void;
    },
  ): StreamHeartbeatController {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let lostNotified = false;
    let lostReason: ReservationLossReason | null = null;
    let consecutiveFailures = 0;
    let inFlight: Promise<void> | null = null;
    let activeDbCall: Promise<unknown> | null = null;

    const intervalMs = Math.max(20, options?.intervalMs ?? handle.heartbeatIntervalMs);
    const extensionMs = Math.max(intervalMs + 50, options?.leaseExtensionMs ?? handle.leaseExtensionMs);
    const timeoutMs = Math.max(
      10,
      options?.heartbeatTimeoutMs ??
        (intervalMs < 1_000
          ? Math.max(20, Math.min(intervalMs * 2, Math.floor(extensionMs * 0.6)))
          : DEFAULT_HEARTBEAT_TIMEOUT_MS),
    );
    const maxConsecutiveFailures = Math.max(
      1,
      options?.maxConsecutiveFailures ?? DEFAULT_HEARTBEAT_MAX_CONSECUTIVE_FAILURES,
    );
    const leaseSafetyMarginMs = Math.min(10_000, Math.max(15, Math.floor(extensionMs * 0.25)));

    const notifyLoss = (reason: ReservationLossReason) => {
      stopped = true;
      lostReason = reason;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!lostNotified) {
        lostNotified = true;
        options?.onLostReservation?.(reason);
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (stopped || !handle.enabled || handle.reconciled || lostNotified) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void runScheduledPulse();
      }, Math.max(5, delayMs));
    };

    const executeSinglePulse = async (
      isStartup: boolean,
    ): Promise<{ nextDelayMs: number | null }> => {
      if (stopped || !handle.enabled || handle.reconciled) {
        return { nextDelayMs: null };
      }

      // Guard against launching overlapping D1 heartbeat mutations when a prior call is still wedged
      if (activeDbCall !== null) {
        consecutiveFailures += 1;
        const remainingLeaseMs = handle.expiresAt - nowMs();
        const mustTerminate =
          isStartup ||
          consecutiveFailures >= maxConsecutiveFailures ||
          remainingLeaseMs <= leaseSafetyMarginMs;
        safeLog(mustTerminate ? 'error' : 'warn', 'd1_write_reservation_heartbeat_overlap_blocked', {
          reservationId: handle.reservationId,
          consecutiveFailures,
          remainingLeaseMs,
        });
        if (mustTerminate) {
          notifyLoss('heartbeat_timeout');
          if (isStartup) {
            throw new RelayNestError({
              httpStatus: 503,
              code: 'service_unavailable',
              message: 'Initial stream write-budget heartbeat timed out.',
              type: 'api_error',
              retryable: true,
              retryAfterSeconds: 5,
            });
          }
          return { nextDelayMs: null };
        }
        return {
          nextDelayMs: Math.max(10, Math.min(intervalMs, Math.floor((remainingLeaseMs - leaseSafetyMarginMs) / 2))),
        };
      }

      const now = nowMs();
      const nextExpiresAt = now + extensionMs;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const dbPromise = this.budgetRepo.heartbeatReservation({
        reservationId: handle.reservationId,
        nextExpiresAt,
        heartbeatPhysicalCost: HEARTBEAT_PHYSICAL_WRITE_COST,
        now,
      });
      const trackedPromise = dbPromise.finally(() => {
        if (activeDbCall === trackedPromise) {
          activeDbCall = null;
        }
      });
      // Prevent unhandled rejection if timeout fires first and dbPromise rejects later
      trackedPromise.catch(() => {});
      activeDbCall = trackedPromise;

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('d1_write_reservation_heartbeat_timeout'));
        }, timeoutMs);
      });

      try {
        const result = await Promise.race([trackedPromise, timeoutPromise]);
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (!result.active) {
          safeLog('error', 'd1_write_reservation_lost_during_stream', {
            reservationId: handle.reservationId,
            isStartup,
          });
          notifyLoss('reservation_lost');
          if (isStartup) {
            throw new RelayNestError({
              httpStatus: 503,
              code: 'service_unavailable',
              message: 'Stream write-budget reservation was no longer active at startup.',
              type: 'api_error',
              retryable: true,
              retryAfterSeconds: 5,
            });
          }
          return { nextDelayMs: null };
        }

        consecutiveFailures = 0;
        handle.expiresAt = Math.max(handle.expiresAt, nextExpiresAt);
        return { nextDelayMs: intervalMs };
      } catch (err) {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (err instanceof RelayNestError) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : 'unknown';
        const isTimeout = errMsg === 'd1_write_reservation_heartbeat_timeout';
        const failureReason: ReservationLossReason = isTimeout
          ? 'heartbeat_timeout'
          : 'heartbeat_failed';

        if (isStartup) {
          safeLog('error', 'd1_write_reservation_startup_heartbeat_failed', {
            reservationId: handle.reservationId,
            reason: failureReason,
            error: errMsg,
          });
          notifyLoss(failureReason);
          throw new RelayNestError({
            httpStatus: 503,
            code: 'service_unavailable',
            message: 'Stream write-budget lease could not be confirmed.',
            type: 'api_error',
            retryable: true,
            retryAfterSeconds: 5,
          });
        }

        consecutiveFailures += 1;
        const remainingLeaseMs = handle.expiresAt - nowMs();
        const exhaustedRetries = consecutiveFailures >= maxConsecutiveFailures;
        const leaseUnsafe = remainingLeaseMs <= leaseSafetyMarginMs;

        if (exhaustedRetries || leaseUnsafe) {
          safeLog('error', 'd1_write_reservation_heartbeat_terminated', {
            reservationId: handle.reservationId,
            reason: failureReason,
            consecutiveFailures,
            remainingLeaseMs,
            error: errMsg,
          });
          notifyLoss(failureReason);
          return { nextDelayMs: null };
        }

        safeLog('warn', 'd1_write_reservation_heartbeat_transient_failure', {
          reservationId: handle.reservationId,
          reason: failureReason,
          consecutiveFailures,
          remainingLeaseMs,
          error: errMsg,
        });
        const retryDelayMs = Math.max(
          10,
          Math.min(intervalMs, Math.floor((remainingLeaseMs - leaseSafetyMarginMs) / 2)),
        );
        return { nextDelayMs: retryDelayMs };
      }
    };

    const runScheduledPulse = async (): Promise<void> => {
      if (stopped || !handle.enabled || handle.reconciled || inFlight) return;
      const runPromise = (async () => {
        const outcome = await executeSinglePulse(false);
        if (outcome.nextDelayMs !== null && !stopped && !handle.reconciled) {
          scheduleNext(outcome.nextDelayMs);
        }
      })().finally(() => {
        if (inFlight === runPromise) {
          inFlight = null;
        }
      });
      inFlight = runPromise;
      await runPromise;
    };

    return {
      async start() {
        if (!handle.enabled) return;
        if (stopped || handle.reconciled || lostNotified) {
          throw new RelayNestError({
            httpStatus: 503,
            code: 'service_unavailable',
            message: 'Stream write-budget reservation cannot start in closed state.',
            type: 'api_error',
            retryable: true,
            retryAfterSeconds: 5,
          });
        }
        const startPromise = executeSinglePulse(true).then((outcome) => {
          if (outcome.nextDelayMs !== null && !stopped && !handle.reconciled) {
            scheduleNext(outcome.nextDelayMs);
          }
        });
        const trackedStart = startPromise.finally(() => {
          if (inFlight === trackedStart) {
            inFlight = null;
          }
        });
        inFlight = trackedStart;
        await trackedStart;
      },
      async stop() {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (inFlight) {
          await inFlight.catch(() => {});
          inFlight = null;
        }
      },
      isLost() {
        return lostNotified;
      },
      getLossReason() {
        return lostReason;
      },
    };
  }

  /**
   * Atomically reconciles a reservation in a finally block, pinned to `handle.utcDate`
   * so midnight UTC rollovers attribute writes accurately without corrupting either day.
   */
  async reconcile(
    handle: WriteBudgetReservationHandle,
    trackedDb: TrackedD1Database,
    options?: { hadUncertainFailure?: boolean; now?: number },
  ): Promise<boolean> {
    if (!handle.enabled || handle.reconciled) {
      return false;
    }
    handle.reconciled = true;
    const now = options?.now ?? nowMs();

    try {
      // Non-streaming reservations never run lease heartbeats, so heartbeats_writes is guaranteed 0;
      // reconcileReservation() still gates atomically on status='active'.
      const trackedHeartbeats = handle.isStreaming
        ? ((await this.budgetRepo.getReservationById(handle.reservationId))?.heartbeats_writes ?? 0)
        : 0;

      const execDiff = trackedDb.diffSince(handle.baselineSnapshot);
      const failureSafetyMargin =
        options?.hadUncertainFailure && execDiff.estimatedPhysicalWrites === 0 ? 6 : 0;

      const observedDelta =
        handle.reserveReportedMetaWrites +
        trackedHeartbeats +
        execDiff.reportedMetaRowsWritten +
        RECONCILE_PHYSICAL_WRITE_COST +
        failureSafetyMargin;

      const estimatedDelta =
        handle.reserveEstimatedWrites +
        trackedHeartbeats +
        execDiff.estimatedPhysicalWrites +
        RECONCILE_PHYSICAL_WRITE_COST +
        failureSafetyMargin;

      return await this.budgetRepo.reconcileReservation({
        reservationId: handle.reservationId,
        utcDate: handle.utcDate,
        reservedAmount: handle.reservedWrites,
        observedDelta,
        estimatedDelta,
        now,
      });
    } catch (err) {
      safeLog('warn', 'd1_write_reservation_reconcile_failed', {
        reservationId: handle.reservationId,
        utcDate: handle.utcDate,
        error: err instanceof Error ? err.message : 'unknown',
      });
      return false;
    }
  }

  /**
   * Recovers abandoned (expired) reservations created by crashed Workers.
   * Active reservations (`expires_at > now`) are NEVER modified.
   */
  async recoverExpiredReservations(
    now = nowMs(),
    limit = 10,
  ): Promise<{ recoveredCount: number; releasedWrites: number; settledWrites: number }> {
    const expired = await this.budgetRepo.listExpiredActiveReservations(now, limit);
    let recoveredCount = 0;
    let releasedWrites = 0;
    let settledWrites = 0;

    for (const r of expired) {
      try {
        const evidence = await this.budgetRepo.getCommittedEvidenceForRequest(r.request_id);
        // Estimate committed physical writes safely without undercounting or double-counting
        const reserveAndRl = 5 + 6;
        const attemptUpper =
          evidence.usageEventsCount > 0
            ? evidence.usageEventsCount * 27 + (evidence.hasGatewayRequest ? 22 : 10)
            : 10; // partial attempt headroom prior to usage_events insert
        const computedSettled =
          reserveAndRl + r.heartbeats_writes + attemptUpper + RECOVERY_PHYSICAL_WRITE_COST;
        const settled = Math.max(
          Math.min(r.reserved_writes, 8 + r.heartbeats_writes),
          Math.min(r.reserved_writes, computedSettled),
        );

        const didRecover = await this.budgetRepo.recoverSingleReservation({
          reservationId: r.id,
          utcDate: r.utc_date,
          reservedAmount: r.reserved_writes,
          settledPhysicalWrites: settled,
          cutoffNow: now,
          now,
        });
        if (didRecover) {
          recoveredCount += 1;
          releasedWrites += Math.max(0, r.reserved_writes - settled);
          settledWrites += settled;
        }
      } catch (err) {
        safeLog('warn', 'd1_write_reservation_recover_failed', {
          reservationId: r.id,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    return { recoveredCount, releasedWrites, settledWrites };
  }

  async recordDirectTrackedWrites(
    trackedDb: TrackedD1Database,
    baseline: WriteAccountingSnapshot,
    now = nowMs(),
  ): Promise<void> {
    try {
      if (!(await this.isGuardEnabled())) return;
      const diff = trackedDb.diffSince(baseline);
      if (diff.estimatedPhysicalWrites === 0 && diff.reportedMetaRowsWritten === 0) return;
      const selfWriteEst = estimatePhysicalWritesForStatement({
        sql: 'UPDATE d1_write_budget_daily SET observed_writes = 1 WHERE utc_date = ?',
        changes: 1,
      });
      await this.budgetRepo.incrementDirectWrites({
        utcDate: utcDateString(now),
        observedDelta: diff.reportedMetaRowsWritten + selfWriteEst,
        estimatedDelta: diff.estimatedPhysicalWrites + selfWriteEst,
        now,
      });
    } catch (err) {
      safeLog('warn', 'd1_direct_write_tracking_failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  private async computeLegacySeedFloor(now: number, utcDate: string): Promise<number> {
    const { gateway: gw, attempts: att } = await this.usageRepo.getTodayGatewayAndAttemptSummary(
      dayWindowStart(now),
      utcDate,
    );
    // Conservative physical floor across pre-existing rows of the same UTC day
    return gw.gatewayRequests * 6 + att.attempts * 9;
  }
}

export function getEffectiveMaxAttemptsForStage(
  configuredMaxAttempts: number,
  stage: WriteGuardStage,
): number {
  if (stage >= 98) return 1;
  if (stage >= 95) return 1;
  if (stage >= 85) return Math.min(configuredMaxAttempts, 2);
  return configuredMaxAttempts;
}

export function shouldSkipDetailedTelemetryForStage(stage: WriteGuardStage): {
  shedQuotasAndTouches: boolean;
  shedUsageEventsAndSuccessRequests: boolean;
  shedAllNonCriticalWrites: boolean;
} {
  return {
    shedQuotasAndTouches: stage >= 75,
    shedUsageEventsAndSuccessRequests: stage >= 95,
    shedAllNonCriticalWrites: stage >= 98,
  };
}
