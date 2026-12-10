import type { Env } from '../types';
import { RateLimitRepository } from '../repositories/rate-limit.repository';
import { SettingsService } from './settings.service';
import { RelayNestError } from '../utils/errors';
import { safeLog } from '../utils/redact';
import {
  dayWindowStart,
  minuteWindowStart,
  nowMs,
  secondsUntilWindowEnd,
} from '../utils/time';

interface MemoryBucket {
  windowStart: number;
  count: number;
  lastAccess: number;
}

/**
 * Bounded per-isolate in-memory fixed-window limiter for pre-auth /admin/v1/*.
 * Performs ZERO D1 writes. NOT global DDoS protection across PoPs/isolates.
 */
export class InMemoryIpLimiter {
  private readonly buckets = new Map<string, MemoryBucket>();
  private readonly maxEntries: number;
  readonly isolateStartedAt = Date.now();
  private totalSeen = 0;

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  checkAndIncrement(scope: string, limit: number, now = nowMs()): {
    allowed: boolean;
    remaining: number;
    resetSeconds: number;
  } {
    this.totalSeen += 1;
    const winStart = minuteWindowStart(now);
    const resetSeconds = secondsUntilWindowEnd(now, winStart, 60_000);
    const existing = this.buckets.get(scope);

    if (existing && existing.windowStart === winStart) {
      existing.lastAccess = now;
      if (existing.count >= limit) {
        return { allowed: false, remaining: 0, resetSeconds };
      }
      existing.count += 1;
      return {
        allowed: true,
        remaining: Math.max(0, limit - existing.count),
        resetSeconds,
      };
    }

    if (this.buckets.size >= this.maxEntries) {
      this.evictOld(winStart);
    }

    this.buckets.set(scope, { windowStart: winStart, count: 1, lastAccess: now });
    return {
      allowed: true,
      remaining: Math.max(0, limit - 1),
      resetSeconds,
    };
  }

  getDiagnostics(): {
    trackedKeys: number;
    maxEntries: number;
    isolateStartedAt: number;
    totalPreAuthSeen: number;
  } {
    return {
      trackedKeys: this.buckets.size,
      maxEntries: this.maxEntries,
      isolateStartedAt: this.isolateStartedAt,
      totalPreAuthSeen: this.totalSeen,
    };
  }

  reset(): void {
    this.buckets.clear();
    this.totalSeen = 0;
  }

  private evictOld(currentWindowStart: number): void {
    for (const [k, v] of this.buckets.entries()) {
      if (v.windowStart < currentWindowStart) {
        this.buckets.delete(k);
      }
    }
    if (this.buckets.size < this.maxEntries) return;

    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of this.buckets.entries()) {
      if (v.lastAccess < oldestTime) {
        oldestTime = v.lastAccess;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      this.buckets.delete(oldestKey);
    }
  }
}

export const sharedPreAuthAdminLimiter = new InMemoryIpLimiter(2000);

export class RateLimitService {
  constructor(
    private readonly rateLimitRepo: RateLimitRepository,
    private readonly settingsService: SettingsService,
    private readonly preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
  ) {}

  async enforceGatewayLimit(
    clientId: string,
    perKeyLimitOverride: number | null,
  ): Promise<{ limit: number; remaining: number; resetSeconds: number }> {
    const now = nowMs();
    let perMinLimit = perKeyLimitOverride;
    let dailyLimit: number | null = null;
    let graceMs = 600_000;

    try {
      if (perMinLimit === null) {
        perMinLimit = await this.settingsService.getNumber('gateway.default_rate_limit_per_min', 60);
      }
      dailyLimit = await this.settingsService.getOptionalPositiveNumber('gateway.daily_rate_limit_per_key');
      graceMs = (await this.settingsService.getNumber('rate_limit.cleanup_grace_seconds', 600)) * 1000;
    } catch {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Rate limiter configuration store is unavailable.',
        type: 'api_error',
        retryable: true,
      });
    }

    const minStart = minuteWindowStart(now);
    const minExpiresAt = minStart + 60_000 + graceMs;
    const minReset = secondsUntilWindowEnd(now, minStart, 60_000);

    let count: number | null;
    try {
      count = await this.rateLimitRepo.acquireSlot(
        `gw:${clientId}`,
        minStart,
        minExpiresAt,
        perMinLimit,
        now,
      );
    } catch {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Rate limiter store is temporarily unavailable.',
        type: 'api_error',
        retryable: true,
      });
    }

    if (count === null) {
      throw new RelayNestError({
        httpStatus: 429,
        code: 'rate_limited',
        message: 'RelayNest rate limit exceeded for this key.',
        type: 'rate_limit_error',
        retryable: true,
        retryAfterSeconds: minReset,
      });
    }

    if (dailyLimit !== null) {
      const dayStart = dayWindowStart(now);
      const dayExpiresAt = dayStart + 86_400_000 + graceMs;
      const dayReset = secondsUntilWindowEnd(now, dayStart, 86_400_000);
      let dailyCount: number | null;
      try {
        dailyCount = await this.rateLimitRepo.acquireSlot(
          `gw_daily:${clientId}`,
          dayStart,
          dayExpiresAt,
          dailyLimit,
          now,
        );
      } catch {
        throw new RelayNestError({
          httpStatus: 503,
          code: 'service_unavailable',
          message: 'Daily rate limiter store is temporarily unavailable.',
          type: 'api_error',
          retryable: true,
        });
      }
      if (dailyCount === null) {
        throw new RelayNestError({
          httpStatus: 429,
          code: 'rate_limited',
          message: 'Daily RelayNest emergency limit exceeded for this key.',
          type: 'rate_limit_error',
          retryable: true,
          retryAfterSeconds: dayReset,
        });
      }
    }

    return {
      limit: perMinLimit,
      remaining: Math.max(0, perMinLimit - count),
      resetSeconds: minReset,
    };
  }

  /**
   * Zero-D1-write pre-auth admin IP throttle.
   * Never reads or writes D1; fails open at edge if Cloudflare RATE_LIMITER binding is absent/errors.
   */
  async enforcePreAuthAdminIp(headers: Headers, env: Env): Promise<void> {
    const environment = (env.ENVIRONMENT ?? 'production').toLowerCase();
    const isProd = environment !== 'development' && environment !== 'test';

    const cfIp = headers.get('cf-connecting-ip')?.trim() || null;
    let scope: string;
    let limit = 300;

    if (cfIp) {
      scope = `admin_ip:${cfIp}`;
    } else if (isProd) {
      scope = 'admin_ip:unknown';
      limit = 30;
      safeLog('warn', 'missing_cf_connecting_ip', { environment });
    } else {
      const realIp = headers.get('x-real-ip')?.trim();
      const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
      const devIp = realIp || xff || 'local';
      scope = `admin_ip:${devIp}`;
    }

    if (env.RATE_LIMITER) {
      try {
        const edgeRes = await env.RATE_LIMITER.limit({ key: scope });
        if (edgeRes && edgeRes.success === false) {
          throw new RelayNestError({
            httpStatus: 429,
            code: 'rate_limited',
            message: 'Too many unauthenticated admin requests.',
            type: 'rate_limit_error',
            retryable: true,
            retryAfterSeconds: 60,
          });
        }
      } catch (err) {
        if (err instanceof RelayNestError) throw err;
        safeLog('warn', 'edge_ratelimiter_unavailable_fail_open', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    const memRes = this.preAuthLimiter.checkAndIncrement(scope, limit);
    if (!memRes.allowed) {
      throw new RelayNestError({
        httpStatus: 429,
        code: 'rate_limited',
        message: 'Too many unauthenticated admin requests.',
        type: 'rate_limit_error',
        retryable: true,
        retryAfterSeconds: memRes.resetSeconds,
      });
    }
  }

  async enforcePostAuthAdminGlobal(): Promise<{ limit: number; remaining: number; resetSeconds: number }> {
    const now = nowMs();
    let limit: number;
    let graceMs: number;
    try {
      limit = await this.settingsService.getNumber('admin.default_rate_limit_per_min', 120);
      graceMs = (await this.settingsService.getNumber('rate_limit.cleanup_grace_seconds', 600)) * 1000;
    } catch {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Admin rate limiter configuration unavailable.',
        type: 'api_error',
        retryable: true,
      });
    }

    const minStart = minuteWindowStart(now);
    const expiresAt = minStart + 60_000 + graceMs;
    const resetSeconds = secondsUntilWindowEnd(now, minStart, 60_000);

    let count: number | null;
    try {
      count = await this.rateLimitRepo.acquireSlot('admin:global', minStart, expiresAt, limit, now);
    } catch {
      throw new RelayNestError({
        httpStatus: 503,
        code: 'service_unavailable',
        message: 'Admin rate limiter store unavailable.',
        type: 'api_error',
        retryable: true,
      });
    }

    if (count === null) {
      throw new RelayNestError({
        httpStatus: 429,
        code: 'rate_limited',
        message: 'Admin API rate limit exceeded.',
        type: 'rate_limit_error',
        retryable: true,
        retryAfterSeconds: resetSeconds,
      });
    }

    return {
      limit,
      remaining: Math.max(0, limit - count),
      resetSeconds,
    };
  }
}
