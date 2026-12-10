import type { Env } from './types';
import { dayWindowStart, nowMs, utcDateString } from './utils/time';
import { ProvidersRepository } from './repositories/providers.repository';
import { CredentialsRepository } from './repositories/credentials.repository';
import { FallbackGroupsRepository } from './repositories/fallback-groups.repository';
import { ModelsRepository } from './repositories/models.repository';
import { KeysRepository } from './repositories/keys.repository';
import { RateLimitRepository } from './repositories/rate-limit.repository';
import { RoutingRepository } from './repositories/routing.repository';
import { UsageRepository } from './repositories/usage.repository';
import { SettingsRepository } from './repositories/settings.repository';
import { AlertsRepository } from './repositories/alerts.repository';
import { AuditRepository } from './repositories/audit.repository';
import { EncryptionService } from './services/encryption.service';
import { AuthService } from './services/auth.service';
import { AuditService } from './services/audit.service';
import { SettingsService } from './services/settings.service';
import { AlertsService } from './services/alerts.service';
import {
  InMemoryIpLimiter,
  RateLimitService,
  sharedPreAuthAdminLimiter,
} from './services/rate-limit.service';
import { HealthService } from './services/health.service';
import { ProviderService } from './services/provider.service';
import { CredentialService } from './services/credential.service';
import { FallbackGroupService } from './services/fallback-group.service';
import { ModelService } from './services/model.service';
import { GatewayKeyService } from './services/gateway-key.service';
import { QuotaService } from './services/quota.service';
import { UsageService } from './services/usage.service';
import { HostingMetricsService } from './services/hosting-metrics.service';
import { RoutingService } from './services/routing.service';
import { FallbackService } from './services/fallback.service';
import { ExecutionService } from './services/execution.service';
import { BackupService } from './services/backup.service';
import { CronService } from './services/cron.service';

export interface AppContainer {
  env: Env;
  preAuthLimiter: InMemoryIpLimiter;
  repos: {
    providers: ProvidersRepository;
    credentials: CredentialsRepository;
    groups: FallbackGroupsRepository;
    models: ModelsRepository;
    keys: KeysRepository;
    rateLimit: RateLimitRepository;
    routing: RoutingRepository;
    usage: UsageRepository;
    settings: SettingsRepository;
    alerts: AlertsRepository;
    audit: AuditRepository;
  };
  services: {
    encryption: EncryptionService;
    auth: AuthService;
    audit: AuditService;
    settings: SettingsService;
    alerts: AlertsService;
    rateLimit: RateLimitService;
    health: HealthService;
    providers: ProviderService;
    credentials: CredentialService;
    groups: FallbackGroupService;
    models: ModelService;
    keys: GatewayKeyService;
    quotas: QuotaService;
    usage: UsageService;
    hosting: HostingMetricsService;
    routing: RoutingService;
    fallback: FallbackService;
    execution: ExecutionService;
    backup: BackupService;
    cron: CronService;
  };
}

/**
 * Constructs per-request repositories and domain services bound to the current Worker Env.
 */
export function createContainer(
  env: Env,
  preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
): AppContainer {
  const providersRepo = new ProvidersRepository(env.DB);
  const credentialsRepo = new CredentialsRepository(env.DB);
  const groupsRepo = new FallbackGroupsRepository(env.DB);
  const modelsRepo = new ModelsRepository(env.DB);
  const keysRepo = new KeysRepository(env.DB);
  const rateLimitRepo = new RateLimitRepository(env.DB);
  const routingRepo = new RoutingRepository(env.DB);
  const usageRepo = new UsageRepository(env.DB);
  const settingsRepo = new SettingsRepository(env.DB);
  const alertsRepo = new AlertsRepository(env.DB);
  const auditRepo = new AuditRepository(env.DB);

  const encryption = new EncryptionService(env);
  const auth = new AuthService(keysRepo);
  const audit = new AuditService(auditRepo);
  const settings = new SettingsService(settingsRepo);
  const alerts = new AlertsService(alertsRepo, settings);
  const rateLimit = new RateLimitService(rateLimitRepo, settings, preAuthLimiter);
  const health = new HealthService(env.DB, settingsRepo);
  const shouldShedTelemetry = async (): Promise<boolean> => {
    try {
      const guardEnabled = await settings.getBoolean('security.d1_write_guard_enabled', false);
      if (!guardEnabled) return false;
      const now = nowMs();
      const all = await settings.getAll();
      const d1Plan = all['plan.d1'] as { rows_written_per_day?: number } | undefined;
      const dailyLimit =
        typeof d1Plan?.rows_written_per_day === 'number' && d1Plan.rows_written_per_day > 0
          ? d1Plan.rows_written_per_day
          : 100_000;
      const [gw, att] = await Promise.all([
        usageRepo.getTodayGatewaySummary(dayWindowStart(now)),
        usageRepo.getTodayAttemptSummary(utcDateString(now)),
      ]);
      const estWrites = gw.gatewayRequests * 2 + att.attempts * 4;
      if (estWrites >= dailyLimit * 0.9) {
        await alerts.raiseDeduped({
          type: 'hosting_threshold',
          severity: 'emergency',
          title: 'D1 write guard activated (shedding non-critical telemetry)',
          detail: `Estimated local D1 writes (${estWrites}) reached >= 90% of configured threshold (${dailyLimit}).`,
          resourceType: 'd1',
          resourceId: 'relaynest-db',
        });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const quotas = new QuotaService(usageRepo, credentialsRepo, alerts, shouldShedTelemetry);
  const usage = new UsageService(usageRepo);
  const hosting = new HostingMetricsService(usageRepo, settings, env, preAuthLimiter);
  const routing = new RoutingService(
    routingRepo,
    modelsRepo,
    groupsRepo,
    credentialsRepo,
    usageRepo,
    settings,
    audit,
    env,
  );
  const fallback = new FallbackService(providersRepo, credentialsRepo, alerts);
  const execution = new ExecutionService(
    routing,
    fallback,
    encryption,
    usage,
    quotas,
    settings,
    keysRepo,
    env,
  );
  const providers = new ProviderService(
    providersRepo,
    credentialsRepo,
    settings,
    encryption,
    audit,
    alerts,
    quotas,
    env,
  );
  const credentials = new CredentialService(
    credentialsRepo,
    providersRepo,
    encryption,
    audit,
    alerts,
    quotas,
    settings,
    env,
  );
  const groups = new FallbackGroupService(groupsRepo, modelsRepo, audit, env);
  const models = new ModelService(
    modelsRepo,
    providersRepo,
    groupsRepo,
    credentialsRepo,
    encryption,
    audit,
    env,
  );
  const keys = new GatewayKeyService(keysRepo, audit);
  const backup = new BackupService(
    env.DB,
    providersRepo,
    groupsRepo,
    modelsRepo,
    routingRepo,
    settingsRepo,
    keysRepo,
    audit,
    env,
    settings,
  );
  const cron = new CronService(
    rateLimitRepo,
    usageRepo,
    auditRepo,
    alertsRepo,
    settings,
    hosting,
    alerts,
  );

  return {
    env,
    preAuthLimiter,
    repos: {
      providers: providersRepo,
      credentials: credentialsRepo,
      groups: groupsRepo,
      models: modelsRepo,
      keys: keysRepo,
      rateLimit: rateLimitRepo,
      routing: routingRepo,
      usage: usageRepo,
      settings: settingsRepo,
      alerts: alertsRepo,
      audit: auditRepo,
    },
    services: {
      encryption,
      auth,
      audit,
      settings,
      alerts,
      rateLimit,
      health,
      providers,
      credentials,
      groups,
      models,
      keys,
      quotas,
      usage,
      hosting,
      routing,
      fallback,
      execution,
      backup,
      cron,
    },
  };
}
