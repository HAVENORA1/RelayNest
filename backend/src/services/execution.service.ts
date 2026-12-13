import type { Env } from '../types';
import type { NormalizedProviderError } from '../adapters/adapter.interface';
import { KeysRepository } from '../repositories/keys.repository';
import { AccountsRepository } from '../repositories/accounts.repository';
import type { RoutingPolicyRow } from '../repositories/routing.repository';
import { RoutingService, type ResolvedCandidate } from './routing.service';
import { FallbackService } from './fallback.service';
import { EncryptionService } from './encryption.service';
import type { UsageEventRow, GatewayRequestRow } from '../repositories/usage.repository';
import { UsageService } from './usage.service';
import { QuotaService } from './quota.service';
import { SettingsService } from './settings.service';
import {
  getEffectiveMaxAttemptsForStage,
  shouldSkipDetailedTelemetryForStage,
  type StreamHeartbeatController,
  type WriteBudgetReservationHandle,
  type WriteBudgetService,
} from './write-budget.service';
import type { TrackedD1Database } from '../utils/tracked-d1';
import { encodeSseErrorEvent } from '../adapters/streaming';
import type { ValidatedChatRequest } from '../schemas/gateway.schema';
import { RelayNestError } from '../utils/errors';
import { validateProviderUrl } from '../utils/ssrf';
import { estimateInputTokens, estimateTokensFromText } from '../utils/tokens';
import { nowMs } from '../utils/time';

export type ExecutionOutcome =
  | {
      mode: 'json';
      status: number;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }
  | {
      mode: 'stream';
      status: number;
      stream: ReadableStream<Uint8Array>;
      headers: Record<string, string>;
    };

export class ExecutionService {
  constructor(
    private readonly routingService: RoutingService,
    private readonly fallbackService: FallbackService,
    private readonly encryptionService: EncryptionService,
    private readonly usageService: UsageService,
    private readonly quotaService: QuotaService,
    private readonly settingsService: SettingsService,
    private readonly keysRepo: KeysRepository,
    private readonly accountsRepo: AccountsRepository,
    private readonly env: Env,
  ) {}

  async executeChatCompletion(input: {
    requestId: string;
    requestStartMs: number;
    clientId: string;
    req: ValidatedChatRequest;
    requestSignal?: AbortSignal;
    ctx?: { waitUntil(promise: Promise<unknown>): void };
    writeBudget?: WriteBudgetService;
    reservation?: WriteBudgetReservationHandle;
    trackedDb?: TrackedD1Database;
    preloadedPolicy?: RoutingPolicyRow;
    heartbeatIntervalMs?: number;
    leaseExtensionMs?: number;
    heartbeatTimeoutMs?: number;
    heartbeatMaxConsecutiveFailures?: number;
  }): Promise<ExecutionOutcome> {
    const { requestId, requestStartMs, clientId, req, requestSignal, reservation } = input;
    let attempts = 0;
    let resolvedPublicModel: string | null = req.model === 'auto' ? null : req.model;
    const stageFlags = reservation?.enabled
      ? shouldSkipDetailedTelemetryForStage(reservation.stage)
      : {
          shedQuotasAndTouches: false,
          shedUsageEventsAndSuccessRequests: false,
          shedAllNonCriticalWrites: false,
        };
    const buildAttemptStatements = (event: UsageEventRow, isRateLimit: boolean): D1PreparedStatement[] => {
      if (stageFlags.shedAllNonCriticalWrites) return [];
      return this.usageService.prepareAttemptStatements(event, isRateLimit, {
        skipEventInsert: stageFlags.shedUsageEventsAndSuccessRequests,
      });
    };
    const recordAttemptShedAware = async (event: UsageEventRow, isRateLimit: boolean) => {
      if (stageFlags.shedAllNonCriticalWrites) return;
      await this.usageService.recordAttemptBestEffort(event, isRateLimit, {
        skipEventInsert: stageFlags.shedUsageEventsAndSuccessRequests,
      });
    };
    const recordGatewayShedAware = async (row: GatewayRequestRow) => {
      if (stageFlags.shedAllNonCriticalWrites) return;
      if (stageFlags.shedUsageEventsAndSuccessRequests && row.status === 'success') return;
      await this.usageService.recordGatewayRequestBestEffort(row);
    };
    const commitWinningOutcomeBatch = async (params: {
      candidate: ResolvedCandidate;
      endNow: number;
      activeProbeToken?: string;
      attemptEvent: UsageEventRow;
      gatewayRow: GatewayRequestRow;
    }) => {
      const healthStmts = this.fallbackService.prepareSuccessStatements(
        params.candidate,
        params.endNow,
        params.activeProbeToken,
      );
      if (!stageFlags.shedQuotasAndTouches) {
        healthStmts.push(
          this.keysRepo.prepareTouchLastUsedThrottledStatement(clientId, params.endNow),
        );
      }
      const usageStmts: D1PreparedStatement[] = [
        ...buildAttemptStatements(params.attemptEvent, false),
        ...(stageFlags.shedAllNonCriticalWrites ||
        (stageFlags.shedUsageEventsAndSuccessRequests && params.gatewayRow.status === 'success')
          ? []
          : [this.usageService.prepareGatewayRequestStatement(params.gatewayRow)]),
      ];
      try {
        await this.env.DB.batch([...healthStmts, ...usageStmts]);
      } catch {
        // Fallback: commit health updates first if usage/gateway telemetry fails
        await this.fallbackService.recordSuccess(
          params.candidate,
          params.endNow,
          params.activeProbeToken,
        );
        if (!stageFlags.shedQuotasAndTouches) {
          await this.keysRepo.touchLastUsedThrottled(clientId, params.endNow).catch(() => {});
        }
        await recordAttemptShedAware(params.attemptEvent, false);
        await recordGatewayShedAware(params.gatewayRow);
      }
    };

    try {
      const policy = input.preloadedPolicy ?? (await this.routingService.getActivePolicy());
      const [
        platformRequestCap,
        platformStreamCap,
        minAttemptBudgetMs,
        streamIdleTimeoutMs,
        streamMaxDurationMs,
        tokenEstimationEnabled,
        hostAllowlist,
      ] = await Promise.all([
        this.settingsService.getVerifiedPlatformRequestCapMs(),
        this.settingsService.getVerifiedPlatformStreamCapMs(),
        this.settingsService.getNumber('gateway.min_attempt_budget_ms', 2000),
        this.settingsService.getNumber('gateway.stream_idle_timeout_ms', 30_000),
        this.settingsService.getNumber('gateway.stream_max_duration_ms', 600_000),
        this.settingsService.getBoolean('gateway.token_estimation_enabled', true),
        this.settingsService.getStringArray('security.provider_host_allowlist'),
      ]);

      const effectiveOverallTimeoutMs =
        platformRequestCap !== null
          ? Math.min(policy.request_timeout_ms, platformRequestCap)
          : policy.request_timeout_ms;
      const effectiveStreamMaxMs =
        platformStreamCap !== null
          ? Math.min(streamMaxDurationMs, platformStreamCap)
          : streamMaxDurationMs;
      const deadlineMs = requestStartMs + effectiveOverallTimeoutMs;
      const effectiveMaxTotalAttempts = reservation?.enabled
        ? getEffectiveMaxAttemptsForStage(policy.max_total_attempts, reservation.stage)
        : policy.max_total_attempts;

      if (req.stream && input.writeBudget && reservation?.enabled) {
        if (input.heartbeatIntervalMs !== undefined) {
          reservation.heartbeatIntervalMs = input.heartbeatIntervalMs;
        }
        if (input.leaseExtensionMs !== undefined) {
          reservation.leaseExtensionMs = input.leaseExtensionMs;
        }
        await input.writeBudget.upgradeToStreaming(reservation, effectiveStreamMaxMs);
      }

      const candidates = await this.routingService.resolveCandidates(req, policy, nowMs());

      const providerAttemptCounts = new Map<string, number>();
      let lastError: NormalizedProviderError | null = null;
      let lastCandidate: ResolvedCandidate | null = null;
      let sawOnlyAuthErrors = true;
      let sawAnyAuthError = false;

      for (const candidate of candidates) {
        if (attempts >= effectiveMaxTotalAttempts) break;

        if (attempts >= 1 && candidate.member.fallback_enabled !== 1) {
          continue;
        }

        const provCount = providerAttemptCounts.get(candidate.member.provider_id) ?? 0;
        if (provCount >= policy.max_per_provider_attempts) {
          continue;
        }

        const remainingBudget = deadlineMs - nowMs();
        if (remainingBudget <= 0) {
          throw new RelayNestError({
            httpStatus: 504,
            code: 'provider_timeout',
            message: 'Overall gateway request timeout exceeded.',
            type: 'api_error',
            retryable: true,
            model: resolvedPublicModel ?? req.model,
          });
        }
        if (remainingBudget < minAttemptBudgetMs) {
          if (attempts === 0) {
            throw new RelayNestError({
              httpStatus: 504,
              code: 'provider_timeout',
              message: 'Remaining request timeout budget is below the minimum attempt threshold.',
              type: 'api_error',
              retryable: true,
              model: resolvedPublicModel ?? req.model,
            });
          }
          break;
        }

        const effectiveAttemptTimeoutMs = Math.min(candidate.member.timeout_ms, remainingBudget);

        // Just-in-time single-Worker half-open probe lease acquisition (0 attempt cost if race lost)
        let activeProbeToken: string | undefined;
        let probeSettled = false;
        let handedOffProbeToStream = false;
        if (candidate.requiresHalfOpenProbe) {
          const probeLeaseMs = Math.min(effectiveAttemptTimeoutMs + 5_000, 125_000);
          const acquired = await this.accountsRepo.tryAcquireHalfOpenProbe(
            candidate.account.id,
            nowMs(),
            probeLeaseMs,
          );
          if (!acquired) {
            continue;
          }
          activeProbeToken = acquired;
        }

        const releaseUnusedProbe = async () => {
          if (activeProbeToken && !probeSettled && !handedOffProbeToStream) {
            probeSettled = true;
            await this.fallbackService.releaseHalfOpenProbeLease(
              candidate.account.id,
              activeProbeToken,
              nowMs(),
            );
          }
        };

        let attemptStart = nowMs();
        try {
          attempts += 1;
          providerAttemptCounts.set(candidate.member.provider_id, provCount + 1);
          resolvedPublicModel = candidate.member.public_id;
          lastCandidate = candidate;
          attemptStart = nowMs();

          // SSRF check immediately before outbound call
          validateProviderUrl(candidate.member.base_url, {
            environment: this.env.ENVIRONMENT,
            hostAllowlist,
          });

          let extraHeaders: Record<string, string> = {};
          try {
            extraHeaders = JSON.parse(candidate.member.extra_headers_json) as Record<string, string>;
          } catch {
            extraHeaders = {};
          }

          const plaintextSecret = await this.encryptionService.decryptCredential(
            candidate.credential.encrypted_secret,
            candidate.member.provider_id,
            candidate.credential.id,
          );

          const adapterCtx = {
            provider: {
              id: candidate.member.provider_id,
              name: candidate.member.provider_name,
              baseUrl: candidate.member.base_url,
              authType: candidate.member.auth_type,
              authHeaderName: candidate.member.auth_header_name,
              requestPath: candidate.member.request_path,
              extraHeaders,
              timeoutMs: effectiveAttemptTimeoutMs,
            },
            credential: { plaintextSecret },
            requestId,
            modelMetadata: candidate.modelMetadata,
          };

          const call = candidate.adapter.buildChatCall(adapterCtx, {
            ...req,
            model: candidate.member.upstream_model_id,
          });

          const preStreamController = new AbortController();
          const attemptTimer = setTimeout(() => preStreamController.abort(new Error('attempt_timeout')), effectiveAttemptTimeoutMs);
          const overallTimer = setTimeout(() => preStreamController.abort(new Error('overall_deadline')), remainingBudget);
          const onParentAbort = () => preStreamController.abort(new Error('client_disconnected'));
          if (requestSignal) {
            if (requestSignal.aborted) {
              clearTimeout(attemptTimer);
              clearTimeout(overallTimer);
              await releaseUnusedProbe();
              throw new RelayNestError({
                httpStatus: 499,
                code: 'invalid_request',
                message: 'Client disconnected.',
                type: 'invalid_request_error',
                retryable: false,
              });
            }
            requestSignal.addEventListener('abort', onParentAbort, { once: true });
          }

          let response: Response;
          try {
            response = await fetch(call.url, {
              method: call.method,
              headers: call.headers,
              body: JSON.stringify(call.body),
              redirect: 'manual',
              signal: preStreamController.signal,
            });
          } catch (fetchErr) {
            clearTimeout(attemptTimer);
            clearTimeout(overallTimer);
            requestSignal?.removeEventListener('abort', onParentAbort);

            const isOverallDeadline = preStreamController.signal.reason instanceof Error &&
              preStreamController.signal.reason.message === 'overall_deadline';
            const isTimeout =
              isOverallDeadline ||
              (fetchErr instanceof DOMException && fetchErr.name === 'AbortError') ||
              (fetchErr instanceof Error && /timeout|abort/i.test(fetchErr.message));

            const normalizedErr: NormalizedProviderError = {
              httpStatus: isTimeout ? 504 : 502,
              providerStatus: isTimeout ? 504 : 502,
              providerCode: isTimeout ? 'provider_timeout' : 'network_error',
              messageSafe: isTimeout
                ? 'Upstream provider request timed out.'
                : 'Network failure while contacting upstream provider.',
              retryable: true,
            };

            sawOnlyAuthErrors = false;
            lastError = normalizedErr;
            const failEndNow = nowMs();
            const attemptEvent: UsageEventRow = {
              id: `usg_${crypto.randomUUID()}`,
              request_id: requestId,
              attempt_no: attempts,
              client_id: clientId,
              provider_id: candidate.member.provider_id,
              account_id: candidate.account.id,
              credential_id: candidate.credential.id,
              model_group_public_id: candidate.member.public_id,
              model_upstream_id: candidate.member.upstream_model_id,
              status: 'error',
              http_status: normalizedErr.httpStatus,
              error_code: normalizedErr.providerCode ?? 'network_error',
              retryable: 1,
              input_tokens: null,
              output_tokens: null,
              total_tokens: null,
              token_source: 'unavailable',
              duration_ms: failEndNow - attemptStart,
              created_at: failEndNow,
            };
            await this.fallbackService.recordFailure(
              candidate,
              normalizedErr,
              policy,
              failEndNow,
              activeProbeToken,
              {
                stmts: buildAttemptStatements(attemptEvent, false),
                requestId,
                attemptNo: attempts,
              },
            );
            probeSettled = true;
            if (isOverallDeadline) {
              throw new RelayNestError({
                httpStatus: 504,
                code: 'provider_timeout',
                message: 'Overall gateway request timeout exceeded.',
                type: 'api_error',
                retryable: true,
                provider: candidate.member.provider_name,
                model: candidate.member.public_id,
              });
            }
            continue;
          }

          if (response.status >= 300 && response.status < 400) {
            clearTimeout(attemptTimer);
            clearTimeout(overallTimer);
            requestSignal?.removeEventListener('abort', onParentAbort);
            await releaseUnusedProbe();
            const redirectErr: NormalizedProviderError = {
              httpStatus: 502,
              providerStatus: response.status,
              providerCode: 'unexpected_redirect',
              messageSafe: 'Upstream provider attempted an unauthorized HTTP redirect.',
              retryable: false,
            };
            sawOnlyAuthErrors = false;
            lastError = redirectErr;
            await recordAttemptShedAware(
              {
                id: `usg_${crypto.randomUUID()}`,
                request_id: requestId,
                attempt_no: attempts,
                client_id: clientId,
                provider_id: candidate.member.provider_id,
                account_id: candidate.account.id,
                credential_id: candidate.credential.id,
                model_group_public_id: candidate.member.public_id,
                model_upstream_id: candidate.member.upstream_model_id,
                status: 'error',
                http_status: 502,
                error_code: 'unexpected_redirect',
                retryable: 0,
                input_tokens: null,
                output_tokens: null,
                total_tokens: null,
                token_source: 'unavailable',
                duration_ms: nowMs() - attemptStart,
                created_at: nowMs(),
              },
              false,
            );
            break;
          }

          if (!response.ok) {
            const errText = await response.text();
            clearTimeout(attemptTimer);
            clearTimeout(overallTimer);
            requestSignal?.removeEventListener('abort', onParentAbort);

            const classified = candidate.adapter.classifyError(adapterCtx, response.status, response.headers, errText);
            if (classified.credentialInvalid) {
              sawAnyAuthError = true;
            } else {
              sawOnlyAuthErrors = false;
            }
            lastError = classified;
            const isRateLimit = response.status === 429 || classified.providerCode === 'rate_limited' || classified.providerCode === 'RESOURCE_EXHAUSTED';
            const errEndNow = nowMs();
            const attemptEvent: UsageEventRow = {
              id: `usg_${crypto.randomUUID()}`,
              request_id: requestId,
              attempt_no: attempts,
              client_id: clientId,
              provider_id: candidate.member.provider_id,
              account_id: candidate.account.id,
              credential_id: candidate.credential.id,
              model_group_public_id: candidate.member.public_id,
              model_upstream_id: candidate.member.upstream_model_id,
              status: 'error',
              http_status: classified.httpStatus,
              error_code: classified.providerCode ?? `http_${response.status}`,
              retryable: classified.retryable ? 1 : 0,
              input_tokens: null,
              output_tokens: null,
              total_tokens: null,
              token_source: 'unavailable',
              duration_ms: errEndNow - attemptStart,
              created_at: errEndNow,
            };

            await this.fallbackService.recordFailure(
              candidate,
              classified,
              policy,
              errEndNow,
              activeProbeToken,
              {
                stmts: buildAttemptStatements(attemptEvent, isRateLimit),
                requestId,
                attemptNo: attempts,
              },
            );
            probeSettled = true;

            if (!classified.retryable) {
              throw new RelayNestError({
                httpStatus: classified.httpStatus,
                code: 'provider_error',
                message: classified.messageSafe,
                type: 'api_error',
                retryable: false,
                provider: candidate.member.provider_name,
                model: candidate.member.public_id,
              });
            }
            continue;
          }

          // 2xx streaming path: wait for first byte BEFORE committing SSE response so pre-byte failures can fallback
          if (req.stream && candidate.adapter.createStreamTranslator && response.body) {
            const reader = response.body.getReader();
            const onPreStreamAbort = () => {
              reader.cancel(preStreamController.signal.reason ?? 'aborted').catch(() => {});
            };
            if (preStreamController.signal.aborted) {
              onPreStreamAbort();
            } else {
              preStreamController.signal.addEventListener('abort', onPreStreamAbort, { once: true });
            }

            let firstChunk: ReadableStreamReadResult<Uint8Array>;
            try {
              firstChunk = await reader.read();
              if (preStreamController.signal.aborted && firstChunk.done) {
                throw preStreamController.signal.reason instanceof Error
                  ? preStreamController.signal.reason
                  : new DOMException('Aborted', 'AbortError');
              }
            } catch (readErr) {
              preStreamController.signal.removeEventListener('abort', onParentAbort);
              preStreamController.signal.removeEventListener('abort', onPreStreamAbort);
              clearTimeout(attemptTimer);
              clearTimeout(overallTimer);
              requestSignal?.removeEventListener('abort', onParentAbort);

              if (
                preStreamController.signal.reason instanceof Error &&
                preStreamController.signal.reason.message === 'client_disconnected'
              ) {
                await releaseUnusedProbe();
                throw new RelayNestError({
                  httpStatus: 499,
                  code: 'invalid_request',
                  message: 'Client disconnected.',
                  type: 'invalid_request_error',
                  retryable: false,
                });
              }
              const streamErr: NormalizedProviderError = {
                httpStatus: 502,
                providerStatus: 502,
                providerCode: 'stream_init_failed',
                messageSafe: readErr instanceof Error ? readErr.message : 'Upstream stream failed before first byte.',
                retryable: true,
              };
              sawOnlyAuthErrors = false;
              lastError = streamErr;
              const initErrNow = nowMs();
              const attemptEvent: UsageEventRow = {
                id: `usg_${crypto.randomUUID()}`,
                request_id: requestId,
                attempt_no: attempts,
                client_id: clientId,
                provider_id: candidate.member.provider_id,
                account_id: candidate.account.id,
                credential_id: candidate.credential.id,
                model_group_public_id: candidate.member.public_id,
                model_upstream_id: candidate.member.upstream_model_id,
                status: 'error',
                http_status: 502,
                error_code: 'stream_init_failed',
                retryable: 1,
                input_tokens: null,
                output_tokens: null,
                total_tokens: null,
                token_source: 'unavailable',
                duration_ms: initErrNow - attemptStart,
                created_at: initErrNow,
              };
              await this.fallbackService.recordFailure(
                candidate,
                streamErr,
                policy,
                initErrNow,
                activeProbeToken,
                {
                  stmts: buildAttemptStatements(attemptEvent, false),
                  requestId,
                  attemptNo: attempts,
                },
              );
              probeSettled = true;
              continue;
            }

            // First byte arrived (or stream closed immediately): clear BOTH pre-stream timers!
            preStreamController.signal.removeEventListener('abort', onPreStreamAbort);
            clearTimeout(attemptTimer);
            clearTimeout(overallTimer);
            requestSignal?.removeEventListener('abort', onParentAbort);

            const completionId = `chatcmpl-rn_${requestId.replace(/^req_/, '').slice(0, 24)}`;
            let reportedUsage: { input: number | null; output: number | null; total: number | null } | null = null;
            let streamedText = '';
            let midStreamErrorCode: string | null = null;

            const translator = candidate.adapter.createStreamTranslator(
              candidate.member.public_id,
              completionId,
              req.includeUsage,
              {
                onUsage: (u) => {
                  reportedUsage = {
                    input: u.inputTokens,
                    output: u.outputTokens,
                    total: u.totalTokens,
                  };
                },
                onTextChunk: (t) => {
                  streamedText += t;
                },
                onError: (msgSafe) => {
                  midStreamErrorCode = 'mid_stream_error';
                  return encodeSseErrorEvent(msgSafe, requestId);
                },
              },
            );

            const output = new TransformStream<Uint8Array, Uint8Array>();
            const transReader = translator.readable.getReader();
            const outWriter = output.writable.getWriter();
            let downstreamCancelled = false;
            outWriter.closed.catch(() => {
              downstreamCancelled = true;
              reader.cancel('downstream_cancelled').catch(() => {});
            });
            const pipePromise = (async () => {
              try {
                while (true) {
                  const { done, value } = await transReader.read();
                  if (done) break;
                  if (value) {
                    try {
                      await outWriter.write(value);
                    } catch {
                      downstreamCancelled = true;
                      reader.cancel('downstream_cancelled').catch(() => {});
                      break;
                    }
                  }
                }
              } catch {
                // translator aborted on timeout/error; keep outWriter open to emit SSE error event
              }
            })();
            const writer = translator.writable.getWriter();
            const streamProbeToken = activeProbeToken;
            const finalizeStreamUsage = async (streamSucceeded: boolean, errorCode: string | null) => {
              const endNow = nowMs();
              const finalIn = reportedUsage?.input ?? (tokenEstimationEnabled ? estimateInputTokens(req.messages) : null);
              const finalOut = reportedUsage?.output ?? (tokenEstimationEnabled && streamedText.length > 0 ? estimateTokensFromText(streamedText) : null);
              const finalTot =
                reportedUsage?.total ??
                (finalIn !== null && finalOut !== null ? finalIn + finalOut : null);
              const tokenSource = reportedUsage
                ? 'provider_reported'
                : tokenEstimationEnabled && finalIn !== null
                  ? 'estimated'
                  : 'unavailable';

              if (streamSucceeded) {
                await this.fallbackService.recordSuccess(candidate, endNow, streamProbeToken);
              } else if (streamProbeToken) {
                await this.fallbackService.releaseHalfOpenProbeLease(
                  candidate.account.id,
                  streamProbeToken,
                  endNow,
                );
              }
              if (!stageFlags.shedQuotasAndTouches) {
                await this.keysRepo.touchLastUsedThrottled(clientId, endNow).catch(() => {});
              }
              await recordAttemptShedAware(
                {
                  id: `usg_${crypto.randomUUID()}`,
                  request_id: requestId,
                  attempt_no: attempts,
                  client_id: clientId,
                  provider_id: candidate.member.provider_id,
                  account_id: candidate.account.id,
                  credential_id: candidate.credential.id,
                  model_group_public_id: candidate.member.public_id,
                  model_upstream_id: candidate.member.upstream_model_id,
                  status: streamSucceeded ? 'success' : 'error',
                  http_status: streamSucceeded ? 200 : 502,
                  error_code: errorCode,
                  retryable: streamSucceeded ? null : 0,
                  input_tokens: finalIn,
                  output_tokens: finalOut,
                  total_tokens: finalTot,
                  token_source: tokenSource,
                  duration_ms: endNow - attemptStart,
                  created_at: endNow,
                },
                false,
              );
              await recordGatewayShedAware({
                id: requestId,
                client_id: clientId,
                model_requested: req.model,
                model_resolved: candidate.member.public_id,
                status: streamSucceeded ? 'success' : 'provider_error',
                http_status: streamSucceeded ? 200 : 502,
                attempts,
                error_code: errorCode,
                duration_ms: endNow - requestStartMs,
                created_at: endNow,
              });
            };

            let timedOutReason: string | null = null;
            let triggerReadAbort: (() => void) | null = null;
            const abortReadPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
              triggerReadAbort = () => resolve({ done: true, value: undefined });
            });
            const abortActiveStream = (reason: string) => {
              if (!timedOutReason) {
                timedOutReason = reason;
              }
              triggerReadAbort?.();
              reader.cancel(reason).catch(() => {});
            };

            let heartbeatController: StreamHeartbeatController | null = null;
            if (input.writeBudget && reservation?.enabled) {
              heartbeatController = input.writeBudget.createStreamHeartbeatController(reservation, {
                intervalMs: input.heartbeatIntervalMs,
                leaseExtensionMs: input.leaseExtensionMs,
                heartbeatTimeoutMs: input.heartbeatTimeoutMs,
                maxConsecutiveFailures: input.heartbeatMaxConsecutiveFailures,
                onLostReservation: (reason) => {
                  abortActiveStream(reason);
                },
              });
              try {
                await heartbeatController.start();
              } catch (startErr) {
                await heartbeatController.stop().catch(() => {});
                await reader.cancel('write_budget_startup_failed').catch(() => {});
                await writer.abort('write_budget_startup_failed').catch(() => {});
                await outWriter.close().catch(() => {});
                await pipePromise.catch(() => {});
                await releaseUnusedProbe();
                if (startErr instanceof RelayNestError) {
                  throw startErr;
                }
                throw new RelayNestError({
                  httpStatus: 503,
                  code: 'service_unavailable',
                  message: 'Stream write-budget lease could not be confirmed.',
                  type: 'api_error',
                  retryable: true,
                  retryAfterSeconds: 5,
                });
              }
              reservation.handedOffToStream = true;
            }

            handedOffProbeToStream = true;

            const pumpPromise = (async () => {
              let idleTimer: ReturnType<typeof setTimeout> | null = null;
              let maxTimer: ReturnType<typeof setTimeout> | null = null;
              let streamErrored: string | null = null;

              const resetIdle = () => {
                if (idleTimer) clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                  abortActiveStream('stream_idle_timeout');
                }, streamIdleTimeoutMs);
              };

              maxTimer = setTimeout(() => {
                abortActiveStream('stream_max_duration');
              }, effectiveStreamMaxMs);

              const onAbortMidStream = () => {
                abortActiveStream('client_disconnected');
              };
              requestSignal?.addEventListener('abort', onAbortMidStream, { once: true });

              try {
                if (timedOutReason || heartbeatController?.isLost()) {
                  streamErrored = timedOutReason ?? heartbeatController?.getLossReason() ?? 'reservation_lost';
                } else if (!firstChunk.done && firstChunk.value && !midStreamErrorCode) {
                  await writer.write(firstChunk.value);
                }
                if (!streamErrored && !firstChunk.done && !midStreamErrorCode) {
                  resetIdle();
                  while (true) {
                    if (timedOutReason || heartbeatController?.isLost()) {
                      streamErrored =
                        timedOutReason ?? heartbeatController?.getLossReason() ?? 'reservation_lost';
                      break;
                    }
                    const next = await Promise.race([reader.read(), abortReadPromise]);
                    if (timedOutReason || heartbeatController?.isLost()) {
                      streamErrored =
                        timedOutReason ?? heartbeatController?.getLossReason() ?? 'reservation_lost';
                      break;
                    }
                    if (next.done || midStreamErrorCode) break;
                    resetIdle();
                    if (next.value) {
                      await writer.write(next.value);
                      if (timedOutReason || heartbeatController?.isLost()) {
                        streamErrored =
                          timedOutReason ?? heartbeatController?.getLossReason() ?? 'reservation_lost';
                        reader.cancel(streamErrored).catch(() => {});
                        break;
                      }
                      if (midStreamErrorCode) {
                        reader.cancel(midStreamErrorCode).catch(() => {});
                        break;
                      }
                    }
                  }
                }
                if (midStreamErrorCode) {
                  streamErrored = midStreamErrorCode;
                } else if (downstreamCancelled && !streamErrored) {
                  streamErrored = 'client_disconnected';
                }
              } catch (err) {
                streamErrored =
                  midStreamErrorCode ??
                  timedOutReason ??
                  heartbeatController?.getLossReason() ??
                  (downstreamCancelled ? 'client_disconnected' : 'mid_stream_error');
                void err;
              } finally {
                if (idleTimer) clearTimeout(idleTimer);
                if (maxTimer) clearTimeout(maxTimer);
                requestSignal?.removeEventListener('abort', onAbortMidStream);
                if (heartbeatController) {
                  await heartbeatController.stop();
                }
                if (streamErrored && !midStreamErrorCode) {
                  await writer.abort(streamErrored).catch(() => {});
                } else {
                  await writer.close().catch(() => {});
                }
                await pipePromise;

                if (streamErrored && !midStreamErrorCode && streamErrored !== 'client_disconnected') {
                  const msgSafe =
                    streamErrored === 'stream_idle_timeout'
                      ? 'Upstream stream timed out waiting for next chunk.'
                      : streamErrored === 'stream_max_duration'
                        ? 'Upstream stream exceeded maximum duration.'
                        : streamErrored === 'reservation_lost' ||
                            streamErrored === 'heartbeat_failed' ||
                            streamErrored === 'heartbeat_timeout'
                          ? 'Gateway write-budget lease lost; stream terminated cleanly.'
                          : 'Upstream stream failed mid-response.';
                  await outWriter.write(encodeSseErrorEvent(msgSafe, requestId)).catch(() => {});
                }
                await outWriter.close().catch(() => {});
                await finalizeStreamUsage(streamErrored === null, streamErrored);
                if (input.writeBudget && reservation?.enabled && input.trackedDb) {
                  await input.writeBudget.reconcile(reservation, input.trackedDb, {
                    hadUncertainFailure:
                      streamErrored === 'heartbeat_failed' ||
                      streamErrored === 'heartbeat_timeout' ||
                      streamErrored === 'mid_stream_error',
                  });
                }
              }
            })();

            input.ctx?.waitUntil(pumpPromise);

            return {
              mode: 'stream',
              status: 200,
              stream: output.readable,
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                'x-relaynest-provider': candidate.member.provider_name,
                'x-relaynest-upstream-model': candidate.member.upstream_model_id,
              },
            };
          }

          // Non-streaming 2xx path
          const bodyText = await response.text();
          clearTimeout(attemptTimer);
          clearTimeout(overallTimer);
          requestSignal?.removeEventListener('abort', onParentAbort);

          let parsedResult;
          try {
            parsedResult = candidate.adapter.parseChatResult(adapterCtx, response.status, response.headers, bodyText);
          } catch (parseErr) {
            const parseNorm: NormalizedProviderError = {
              httpStatus: 502,
              providerStatus: response.status,
              providerCode: 'malformed_response',
              messageSafe: parseErr instanceof Error ? parseErr.message : 'Upstream returned malformed response.',
              retryable: true,
            };
            sawOnlyAuthErrors = false;
            lastError = parseNorm;
            const parseErrNow = nowMs();
            const attemptEvent: UsageEventRow = {
              id: `usg_${crypto.randomUUID()}`,
              request_id: requestId,
              attempt_no: attempts,
              client_id: clientId,
              provider_id: candidate.member.provider_id,
              account_id: candidate.account.id,
              credential_id: candidate.credential.id,
              model_group_public_id: candidate.member.public_id,
              model_upstream_id: candidate.member.upstream_model_id,
              status: 'error',
              http_status: 502,
              error_code: 'malformed_response',
              retryable: 1,
              input_tokens: null,
              output_tokens: null,
              total_tokens: null,
              token_source: 'unavailable',
              duration_ms: parseErrNow - attemptStart,
              created_at: parseErrNow,
            };
            await this.fallbackService.recordFailure(
              candidate,
              parseNorm,
              policy,
              parseErrNow,
              activeProbeToken,
              {
                stmts: buildAttemptStatements(attemptEvent, false),
                requestId,
                attemptNo: attempts,
              },
            );
            probeSettled = true;
            continue;
          }

          const endNow = nowMs();
          const assistantText = parsedResult.choices.map((c) => c.content).join('');
          const provUsage = parsedResult.usage;
          const estIn = !provUsage && tokenEstimationEnabled ? estimateInputTokens(req.messages) : null;
          const estOut = !provUsage && tokenEstimationEnabled ? estimateTokensFromText(assistantText) : null;
          const estTot = estIn !== null && estOut !== null ? estIn + estOut : null;

          await commitWinningOutcomeBatch({
            candidate,
            endNow,
            activeProbeToken,
            attemptEvent: {
              id: `usg_${crypto.randomUUID()}`,
              request_id: requestId,
              attempt_no: attempts,
              client_id: clientId,
              provider_id: candidate.member.provider_id,
              account_id: candidate.account.id,
              credential_id: candidate.credential.id,
              model_group_public_id: candidate.member.public_id,
              model_upstream_id: candidate.member.upstream_model_id,
              status: 'success',
              http_status: 200,
              error_code: null,
              retryable: null,
              input_tokens: provUsage ? provUsage.inputTokens : estIn,
              output_tokens: provUsage ? provUsage.outputTokens : estOut,
              total_tokens: provUsage ? provUsage.totalTokens : estTot,
              token_source: provUsage
                ? 'provider_reported'
                : tokenEstimationEnabled
                  ? 'estimated'
                  : 'unavailable',
              duration_ms: endNow - attemptStart,
              created_at: endNow,
            },
            gatewayRow: {
              id: requestId,
              client_id: clientId,
              model_requested: req.model,
              model_resolved: candidate.member.public_id,
              status: 'success',
              http_status: 200,
              attempts,
              error_code: null,
              duration_ms: endNow - requestStartMs,
              created_at: endNow,
            },
          });
          probeSettled = true;

          if (!stageFlags.shedQuotasAndTouches && parsedResult.quotaSnapshots && parsedResult.quotaSnapshots.length > 0) {
            await this.quotaService.saveSnapshots(
              candidate.member.provider_id,
              candidate.credential.id,
              parsedResult.quotaSnapshots,
              candidate.account.id,
            );
          }

          const completionId = `chatcmpl-rn_${requestId.replace(/^req_/, '').slice(0, 24)}`;
          const responseBody: Record<string, unknown> = {
            id: completionId,
            object: 'chat.completion',
            created: parsedResult.created,
            model: candidate.member.public_id,
            choices: parsedResult.choices.map((c) => ({
              index: c.index,
              message: { role: c.role, content: c.content },
              finish_reason: c.finishReason,
            })),
          };
          if (provUsage) {
            responseBody.usage = {
              prompt_tokens: provUsage.inputTokens,
              completion_tokens: provUsage.outputTokens,
              total_tokens: provUsage.totalTokens,
            };
          }

          return {
            mode: 'json',
            status: 200,
            body: responseBody,
            headers: {
              'x-relaynest-provider': candidate.member.provider_name,
              'x-relaynest-upstream-model': candidate.member.upstream_model_id,
            },
          };
        } finally {
          await releaseUnusedProbe();
        }
      }

      // All candidates or budget exhausted after >= 1 attempt (or policy caps hit)
      if (sawAnyAuthError && sawOnlyAuthErrors) {
        throw new RelayNestError({
          httpStatus: 502,
          code: 'provider_auth_error',
          message: 'All attempted provider credentials were rejected. Owner intervention required.',
          type: 'api_error',
          retryable: false,
          provider: lastCandidate?.member.provider_name,
          model: resolvedPublicModel ?? req.model,
        });
      }

      if (lastError) {
        throw new RelayNestError({
          httpStatus: lastError.httpStatus,
          code: lastError.providerCode === 'provider_timeout' ? 'provider_timeout' : 'provider_error',
          message: lastError.messageSafe,
          type: 'api_error',
          retryable: lastError.retryable,
          retryAfterSeconds: lastError.retryAfterSeconds,
          provider: lastCandidate?.member.provider_name,
          model: resolvedPublicModel ?? req.model,
        });
      }

      throw new RelayNestError({
        httpStatus: 503,
        code: 'no_provider_available',
        message: 'No eligible provider candidate could execute the request.',
        type: 'api_error',
        retryable: true,
        model: resolvedPublicModel ?? req.model,
      });
    } catch (err) {
      const endNow = nowMs();
      const relayErr =
        err instanceof RelayNestError
          ? err
          : new RelayNestError({
              httpStatus: 500,
              code: 'service_unavailable',
              message: 'Unexpected internal error processing gateway request.',
              type: 'api_error',
              retryable: false,
            });

      const statusCategory =
        relayErr.httpStatus >= 400 && relayErr.httpStatus < 500
          ? 'client_error'
          : relayErr.code === 'no_provider_available'
            ? 'no_provider'
            : relayErr.code === 'service_unavailable'
              ? 'service_error'
              : 'provider_error';

      await recordGatewayShedAware({
        id: requestId,
        client_id: clientId,
        model_requested: req.model,
        model_resolved: resolvedPublicModel,
        status: statusCategory,
        http_status: relayErr.httpStatus,
        attempts,
        error_code: relayErr.code,
        duration_ms: endNow - requestStartMs,
        created_at: endNow,
      });

      throw relayErr;
    }
  }
}
