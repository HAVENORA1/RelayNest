import { Hono } from 'hono';
import type { AppVariables, Env } from '../../types';
import { createContainer } from '../../container';
import { toAccountDto } from '../../services/account.service';
import { toMaskedCredentialDto } from '../../services/credential.service';
import { toRoutingPolicyDto } from './routing.routes';
import type { InMemoryIpLimiter } from '../../services/rate-limit.service';
import { sharedPreAuthAdminLimiter } from '../../services/rate-limit.service';
import { dayWindowStart, nowMs, utcDateString } from '../../utils/time';

export function createAdminDashboardRoutes(
  preAuthLimiter: InMemoryIpLimiter = sharedPreAuthAdminLimiter,
): Hono<{
  Bindings: Env;
  Variables: AppVariables;
}> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get('/dashboard', async (c) => {
    const { repos, services } = createContainer(c.env, preAuthLimiter);
    const now = nowMs();
    const todayStart = dayWindowStart(now);
    const todayDate = utcDateString(now);

    const [
      providers,
      accountRows,
      credentialRows,
      quotas,
      keys,
      groups,
      models,
      routing,
      gwSummary,
      attemptSummary,
      recentRequests,
      hosting,
      alerts,
      staleAfterSeconds,
    ] = await Promise.all([
      services.providers.list(),
      repos.accounts.list(),
      repos.credentials.listAll(),
      services.quotas.listCredentialQuotas(),
      services.keys.list(),
      services.groups.list(),
      services.models.list(),
      services.routing.getActivePolicy(),
      repos.usage.getTodayGatewaySummary(todayStart),
      repos.usage.getTodayAttemptSummary(todayDate),
      repos.usage.getRecentRequests(10),
      services.hosting.getHostingReport(),
      services.alerts.list(true, 50),
      services.settings.getNumber('metrics.local_stale_after_seconds', 120),
    ]);

    const credsByAccount = new Map<string, typeof credentialRows>();
    for (const row of credentialRows) {
      const list = credsByAccount.get(row.account_id) ?? [];
      list.push(row);
      credsByAccount.set(row.account_id, list);
    }
    const accounts = accountRows.map((a) => toAccountDto(a, credsByAccount.get(a.id) ?? [], now));

    const quotaByCred = new Map(
      quotas.map((q) => [String(q.credential_id), q]),
    );

    const credentials = credentialRows.map((row) => ({
      ...toMaskedCredentialDto(row),
      quota: quotaByCred.get(row.id) ?? {
        status: 'unavailable',
        message: 'Quota not exposed by provider',
        snapshots: [],
      },
    }));

    const staleMs = staleAfterSeconds * 1000;
    const gwStale =
      gwSummary.latestRequestAt !== null && now - gwSummary.latestRequestAt > staleMs;
    const attemptStale =
      attemptSummary.latestUpdatedAt !== null &&
      now - attemptSummary.latestUpdatedAt > staleMs;

    const gatewayBaseOrigin = (
      c.env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin
    ).replace(/\/+$/, '');

    return c.json(
      {
        data: {
          gateway_base_url: `${gatewayBaseOrigin}/v1`,
          providers,
          accounts,
          credentials,
          keys,
          groups,
          models,
          routing: toRoutingPolicyDto(routing),
          usage_today: {
            date: todayDate,
            gateway_requests: {
              value: gwSummary.gatewayRequests,
              unit: 'requests',
              source: 'local_d1_observed',
              status: gwStale ? 'stale' : 'locally_observed',
              coverage: 'accepted_gateway_requests',
              observed_at: gwSummary.latestRequestAt ?? now,
              period: 'day',
              stale: gwStale,
            },
            provider_attempts: {
              value: attemptSummary.attempts,
              unit: 'attempts',
              source: 'local_d1_observed',
              status: attemptStale ? 'stale' : 'locally_observed',
              coverage: 'provider_attempts_usage_daily',
              observed_at: attemptSummary.latestUpdatedAt ?? now,
              period: 'day',
              stale: attemptStale,
            },
            attempt_success: {
              value: attemptSummary.success,
              unit: 'attempts',
              source: 'local_d1_observed',
              status: attemptStale ? 'stale' : 'locally_observed',
              coverage: 'provider_attempts_usage_daily',
              observed_at: attemptSummary.latestUpdatedAt ?? now,
              period: 'day',
              stale: attemptStale,
            },
            attempt_failure: {
              value: attemptSummary.failure,
              unit: 'attempts',
              source: 'local_d1_observed',
              status: attemptStale ? 'stale' : 'locally_observed',
              coverage: 'provider_attempts_usage_daily',
              observed_at: attemptSummary.latestUpdatedAt ?? now,
              period: 'day',
              stale: attemptStale,
            },
            tokens: {
              provider_reported: {
                input: attemptSummary.providerInputTokens,
                output: attemptSummary.providerOutputTokens,
                total: attemptSummary.providerTotalTokens,
                source: 'local_d1_observed',
                status: 'locally_observed',
                coverage: 'attempts_where_provider_reported_usage',
                observed_at: attemptSummary.latestUpdatedAt ?? now,
              },
              estimated: {
                input: attemptSummary.estimatedInputTokens,
                output: attemptSummary.estimatedOutputTokens,
                total: attemptSummary.estimatedTotalTokens,
                source: 'local_d1_observed',
                status: 'estimated',
                coverage: 'attempts_without_provider_usage',
                observed_at: attemptSummary.latestUpdatedAt ?? now,
              },
            },
          },
          recent_requests: recentRequests,
          hosting,
          alerts,
        },
      },
      200,
    );
  });

  return router;
}
