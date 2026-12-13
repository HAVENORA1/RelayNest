import { SettingsRepository } from '../repositories/settings.repository';
import {
  ALLOWED_EDITABLE_SETTING_KEYS,
  AlertThresholdsUpdateSchema,
} from '../schemas/admin.schema';
import { RelayNestError } from '../utils/errors';
import { validateAllowlistPattern } from '../utils/public-suffix';
import { nowMs } from '../utils/time';

export interface AlertThresholds {
  notice: number;
  warning: number;
  critical: number;
  emergency: number;
  limit: number;
}

export interface PlatformLimitSetting {
  value: number | null;
  verified: boolean;
  source_url?: string;
  last_verified_at?: number | null;
}

export class SettingsService {
  private allCachePromise: Promise<Record<string, unknown>> | null = null;
  private readonly enableRequestCache: boolean;

  constructor(
    private readonly settingsRepo: SettingsRepository,
    options?: { enableRequestCache?: boolean },
  ) {
    this.enableRequestCache = options?.enableRequestCache ?? false;
  }

  invalidateCache(): void {
    this.allCachePromise = null;
  }

  async getAll(): Promise<Record<string, unknown>> {
    const loadFresh = async (): Promise<Record<string, unknown>> => {
      const rows = await this.settingsRepo.listAll();
      const result: Record<string, unknown> = {};
      for (const row of rows) {
        try {
          result[row.key] = JSON.parse(row.value_json);
        } catch {
          result[row.key] = row.value_json;
        }
      }
      return result;
    };

    if (!this.enableRequestCache) {
      return loadFresh();
    }
    if (!this.allCachePromise) {
      this.allCachePromise = loadFresh().catch((err) => {
        this.allCachePromise = null;
        throw err;
      });
    }
    return this.allCachePromise;
  }

  private async getCachedValue<T>(key: string, fallback: T): Promise<T> {
    if (!this.enableRequestCache) {
      return this.settingsRepo.getJson<T>(key, fallback);
    }
    const all = await this.getAll();
    return Object.prototype.hasOwnProperty.call(all, key) ? (all[key] as T) : fallback;
  }

  async getNumber(key: string, fallback: number): Promise<number> {
    const val = await this.getCachedValue<unknown>(key, fallback);
    return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  }

  async getOptionalPositiveNumber(key: string): Promise<number | null> {
    const val = await this.getCachedValue<unknown>(key, null);
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
  }

  async getBoolean(key: string, fallback: boolean): Promise<boolean> {
    const val = await this.getCachedValue<unknown>(key, fallback);
    return typeof val === 'boolean' ? val : fallback;
  }

  async getStringArray(key: string): Promise<string[]> {
    const val = await this.getCachedValue<unknown>(key, []);
    return Array.isArray(val) ? val.filter((x): x is string => typeof x === 'string') : [];
  }

  async getAlertThresholds(): Promise<AlertThresholds> {
    return this.getCachedValue<AlertThresholds>('alerts.thresholds', {
      notice: 70,
      warning: 80,
      critical: 90,
      emergency: 95,
      limit: 100,
    });
  }

  async getVerifiedPlatformRequestCapMs(): Promise<number | null> {
    const setting = await this.getCachedValue<PlatformLimitSetting | null>(
      'platform.max_request_duration_ms',
      null,
    );
    if (setting && setting.verified && typeof setting.value === 'number' && setting.value > 0) {
      return setting.value;
    }
    return null;
  }

  async getVerifiedPlatformStreamCapMs(): Promise<number | null> {
    const setting = await this.getCachedValue<PlatformLimitSetting | null>(
      'platform.max_stream_duration_ms',
      null,
    );
    if (setting && setting.verified && typeof setting.value === 'number' && setting.value > 0) {
      return setting.value;
    }
    return null;
  }

  async updateSettings(updates: Record<string, unknown>): Promise<Record<string, unknown>> {
    const entries = Object.entries(updates);
    for (const [key, value] of entries) {
      if (!ALLOWED_EDITABLE_SETTING_KEYS.has(key)) {
        throw new RelayNestError({
          httpStatus: 422,
          code: 'validation_failed',
          message: `Setting key "${key}" is unknown or read-only.`,
          type: 'invalid_request_error',
          retryable: false,
          param: key,
        });
      }
      await this.validateSettingValue(key, value, { overrides: updates });
    }
    const now = nowMs();
    await this.settingsRepo.setJsonBatch(
      entries.map(([key, value]) => ({ key, value })),
      now,
    );
    this.invalidateCache();
    return this.getAll();
  }

  async validateSettingValue(
    key: string,
    value: unknown,
    options?: { overrides?: Record<string, unknown>; allowBackupKeys?: boolean },
  ): Promise<void> {
    const fail = (message: string): never => {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message,
        type: 'invalid_request_error',
        retryable: false,
        param: key,
      });
    };

    if (options?.allowBackupKeys && key === 'backup.schema_version') {
      if (value !== 1 && value !== 2) {
        fail('backup.schema_version must be 1 or 2.');
      }
      return;
    }

    if (options?.allowBackupKeys && key === 'alerts.thresholds') {
      const parsed = AlertThresholdsUpdateSchema.safeParse(value);
      if (!parsed.success) {
        fail(parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid alerts.thresholds.');
      }
      return;
    }

    if (!ALLOWED_EDITABLE_SETTING_KEYS.has(key)) {
      fail(`Setting key "${key}" is unknown or read-only.`);
    }

    const assertIntRange = (min: number, max: number) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        fail(`${key} must be an integer between ${min} and ${max}.`);
      }
    };

    const INT_RANGES: Record<string, [number, number]> = {
      'gateway.default_rate_limit_per_min': [1, 10_000],
      'admin.default_rate_limit_per_min': [1, 10_000],
      'admin.ip_rate_limit_per_min': [1, 10_000],
      'admin.missing_ip_rate_limit_per_min': [1, 1_000],
      'rate_limit.cleanup_grace_seconds': [60, 86_400],
      'gateway.body_limit_bytes': [1024, 10_485_760],
      'admin.body_limit_bytes': [1024, 2_097_152],
      'gateway.min_attempt_budget_ms': [1000, 10_000],
      'gateway.stream_idle_timeout_ms': [5000, 120_000],
      'gateway.stream_max_duration_ms': [60_000, 600_000],
      'gateway.message_text_limit_chars': [1000, 1_000_000],
      'metrics.refresh_interval_seconds': [10, 86_400],
      'metrics.local_stale_after_seconds': [10, 86_400],
      'usage.retention_days': [1, 3650],
      'gateway_requests.retention_days': [1, 3650],
      'hosting_metrics.retention_days': [1, 3650],
      'audit.retention_days': [1, 3650],
      'alerts.retention_days': [1, 3650],
    };

    if (key in INT_RANGES) {
      const [min, max] = INT_RANGES[key]!;
      assertIntRange(min, max);
      if (key === 'gateway.stream_max_duration_ms') {
        const overrideCap = options?.overrides?.['platform.max_stream_duration_ms'] as
          | PlatformLimitSetting
          | undefined;
        const platformCap =
          overrideCap !== undefined
            ? overrideCap && overrideCap.verified && typeof overrideCap.value === 'number' && overrideCap.value > 0
              ? overrideCap.value
              : null
            : await this.getVerifiedPlatformStreamCapMs();
        if (platformCap !== null && (value as number) > platformCap) {
          fail(`gateway.stream_max_duration_ms (${value}) exceeds verified platform cap (${platformCap}).`);
        }
      }
      return;
    }

    if (key === 'gateway.daily_rate_limit_per_key') {
      if (value !== null) {
        assertIntRange(1, 1_000_000);
      }
      return;
    }

    if (key === 'gateway.token_estimation_enabled' || key === 'security.d1_write_guard_enabled') {
      if (typeof value !== 'boolean') {
        fail(`${key} must be a boolean.`);
      }
      return;
    }

    if (key === 'security.provider_host_allowlist') {
      if (!Array.isArray(value) || value.length > 100) {
        fail('security.provider_host_allowlist must be an array of up to 100 hostnames.');
      }
      for (const item of value as unknown[]) {
        const err = validateAllowlistPattern(item);
        if (err) {
          fail(err);
        }
      }
      return;
    }

    if (key === 'platform.max_request_duration_ms' || key === 'platform.max_stream_duration_ms') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${key} must be an object with { value, verified }.`);
      }
      const obj = value as Record<string, unknown>;
      if (typeof obj.verified !== 'boolean') {
        fail(`${key}.verified must be a boolean.`);
      }
      const ceiling = key === 'platform.max_request_duration_ms' ? 120_000 : 600_000;
      const floor = key === 'platform.max_request_duration_ms' ? 5_000 : 60_000;
      if (obj.value !== null) {
        if (typeof obj.value !== 'number' || !Number.isInteger(obj.value) || obj.value < floor || obj.value > ceiling) {
          fail(`${key}.value must be null or an integer between ${floor} and ${ceiling}.`);
        }
      }
      return;
    }

    if (key === 'plan.workers' || key === 'plan.d1' || key === 'plan.kv') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${key} must be a valid plan configuration object.`);
      }
      const obj = value as Record<string, unknown>;
      if (typeof obj.verified !== 'boolean') {
        fail(`${key}.verified must be a boolean.`);
      }
      if (typeof obj.name !== 'string' || obj.name.trim() === '') {
        fail(`${key}.name must be a non-empty string.`);
      }
    }
  }
}
