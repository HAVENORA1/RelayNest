import type { Env } from './types';
import { ProvidersRepository } from './repositories/providers.repository';
import { AccountsRepository } from './repositories/accounts.repository';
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
import { WriteBudgetRepository } from './repositories/write-budget.repository';
import { EncryptionService } from './services/encryption.service';
import { AuthService } from './services/auth.service';
import { AuditService } from './services/audit.service';
import { SettingsService } from './services/settings.service';
import { AlertsService } from './services/alerts.service';
import { WriteBudgetService } from './services/write-budget.service';
import {
  InMemoryIpLimiter,
  RateLimitService,
  sharedPreAuthAdminLimiter,
} from './services/rate-limit.service';
import { HealthService } from './services/health.service';
import { ProviderService } from './services/provider.service';
import { AccountService } from './services/account.service';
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
    accounts: AccountsRepository;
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
    writeBudget: WriteBudgetRepository;
  };
  services: {
    encryption: EncryptionService;
    auth: AuthService;
    audit: AuditService;
    settings: SettingsService;
    alerts: AlertsService;
    writeBudget: WriteBudgetService;
    rateLimit: RateLimitService;
    health: HealthService;
    providers: ProviderService;
    accounts: AccountService;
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
  sharedSettings?: SettingsService,
): AppContainer {
  const providersRepo = new ProvidersRepository(env.DB);
  const accountsRepo = new AccountsRepository(env.DB);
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
  const writeBudgetRepo = new WriteBudgetRepository(env.DB);

  const encryption = new EncryptionService(env);
  const auth = new AuthService(keysRepo);
  const audit = new AuditService(auditRepo);
  const settings = sharedSettings ?? new SettingsService(settingsRepo);
  const alerts = new AlertsService(alertsRepo, settings);
  const writeBudget = new WriteBudgetService(writeBudgetRepo, usageRepo, settings, alerts);
  const rateLimit = new RateLimitService(rateLimitRepo, settings, preAuthLimiter);
  const health = new HealthService(env.DB, settingsRepo);
  const shouldShedTelemetry = (): Promise<boolean> => writeBudget.shouldShedTelemetry();

  const quotas = new QuotaService(usageRepo, credentialsRepo, alerts, shouldShedTelemetry, env.DB);
  const usage = new UsageService(usageRepo);
  const hosting = new HostingMetricsService(usageRepo, settings, env, preAuthLimiter);
  const routing = new RoutingService(
    routingRepo,
    modelsRepo,
    groupsRepo,
    accountsRepo,
    credentialsRepo,
    usageRepo,
    settings,
    audit,
    env,
    env.DB,
  );
  const fallback = new FallbackService(
    providersRepo,
    accountsRepo,
    credentialsRepo,
    alerts,
    env,
    env.DB,
  );
  const execution = new ExecutionService(
    routing,
    fallback,
    encryption,
    usage,
    quotas,
    settings,
    keysRepo,
    accountsRepo,
    env,
  );
  const providers = new ProviderService(
    providersRepo,
    accountsRepo,
    credentialsRepo,
    settings,
    encryption,
    audit,
    alerts,
    quotas,
    env,
    routingRepo,
  );
  const accounts = new AccountService(
    accountsRepo,
    providersRepo,
    credentialsRepo,
    encryption,
    audit,
    alerts,
    quotas,
    settings,
    env,
    routingRepo,
  );
  const credentials = new CredentialService(
    credentialsRepo,
    accountsRepo,
    providersRepo,
    encryption,
    audit,
    alerts,
    quotas,
    settings,
    env,
    routingRepo,
  );
  const groups = new FallbackGroupService(groupsRepo, modelsRepo, audit, env);
  const models = new ModelService(
    modelsRepo,
    providersRepo,
    accountsRepo,
    groupsRepo,
    credentialsRepo,
    encryption,
    audit,
    env,
    settings,
  );
  const keys = new GatewayKeyService(keysRepo, audit);
  const backup = new BackupService(
    env.DB,
    providersRepo,
    accountsRepo,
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
    writeBudget,
    writeBudgetRepo,
  );

  return {
    env,
    preAuthLimiter,
    repos: {
      providers: providersRepo,
      accounts: accountsRepo,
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
      writeBudget: writeBudgetRepo,
    },
    services: {
      encryption,
      auth,
      audit,
      settings,
      alerts,
      writeBudget,
      rateLimit,
      health,
      providers,
      accounts,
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
