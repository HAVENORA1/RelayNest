import {
  assert,
  CleanupTracker,
  EXPECTED_STAGING_D1_NAME,
  EXPECTED_STAGING_D1_UUID,
  type KvCleanupAdapter,
  type KvExpirationPreflightOptions,
  newProbeId,
  PacedAdminClient,
  sqlLit,
  verifyLiveStagingPreflightGate,
  type D1Executor,
} from './common.js';

export interface JobCAdminOptions {
  enableAnalyticsRefreshTest?: boolean;
  kv?: KvCleanupAdapter;
  now?: () => number;
  kvPreflight?: KvExpirationPreflightOptions;
}

export interface JobCResult {
  passed: string[];
  analyticsRefreshExecuted: boolean;
}

export async function runJobCAdminTests(
  client: PacedAdminClient,
  d1: D1Executor,
  options: JobCAdminOptions = {},
): Promise<JobCResult> {
  const tracker = new CleanupTracker(client, d1, {
    jobName: 'c',
    kv: options.kv,
    now: options.now,
    kvPreflight: options.kvPreflight,
  });
  tracker.markStart();
  const passed: string[] = [];
  let analyticsRefreshExecuted = false;

  try {
    await d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);
    await tracker.snapshotBaselineExternalState(['models:public:v1']);
    await verifyLiveStagingPreflightGate(client, d1);
    await tracker.flushJournal();

    const settingsRes = await client.admin('GET', '/admin/v1/settings');
    assert(settingsRes.status === 200, `GET /settings expected 200, got ${settingsRes.status}`);
    const origSettings = (settingsRes.json?.data ?? {}) as Record<string, unknown>;
    tracker.trackSettingsSnapshot(origSettings);

    const origAllowlist = Array.isArray(origSettings['security.provider_host_allowlist'])
      ? (origSettings['security.provider_host_allowlist'] as string[])
      : [];
    if (origAllowlist.length > 0) {
      tracker.markSettingsMutated();
      await tracker.flushJournal();
      const alRes = await client.admin('PATCH', '/admin/v1/settings', {
        updates: {
          'security.provider_host_allowlist': Array.from(
            new Set([...origAllowlist, 'api.example.com', 'custom.example.com']),
          ),
        },
      });
      assert(alRes.status === 200, `Failed to extend allowlist for Job C probes: ${alRes.status}`);
    }

    const health = await client.publicGet('/health');
    assert(health.status === 200 && health.json?.status === 'ok', 'GET /health failed');
    passed.push('health_ok');

    // C1 & C2 & C3: Seed tagged gateway_requests, usage_daily, usage_events, audit_events across synthetic dates + same-ms ties
    const dayOldMs = Date.UTC(1999, 11, 1, 10, 0, 0);
    const dayNewMs = Date.UTC(1999, 11, 10, 12, 0, 0);
    const sinceFilterMs = Date.UTC(1999, 11, 5, 0, 0, 0);
    const tieTs = dayNewMs;

    const pOld = newProbeId('prv');
    const pNew = newProbeId('prv');
    const cOld = newProbeId('crd');
    const cNew = newProbeId('crd');
    const keyC = await client.admin('POST', '/admin/v1/keys', {
      label: newProbeId('key'),
      rate_limit_per_min: 60,
    });
    assert(keyC.status === 201, `POST /keys failed: ${keyC.status}`);
    const keyData = keyC.json?.data as { id: string; key: string };
    tracker.keyIds.add(keyData.id);
    client.registerSecret(keyData.key);

    // Track synthetic usage_daily keys strictly before inserting
    tracker.trackUsageDailyKey('1999-12-01', pOld, cOld);
    tracker.trackUsageDailyKey('1999-12-10', pNew, cNew);
    await tracker.flushJournal();

    await d1.execute(`
      INSERT INTO usage_daily (
        date, provider_id, credential_id, attempts_count, success_count, failure_count,
        provider_rate_limit_count, provider_input_tokens, provider_output_tokens,
        provider_total_tokens, estimated_input_tokens, estimated_output_tokens,
        estimated_total_tokens, updated_at
      ) VALUES
      ('1999-12-01', ${sqlLit(pOld)}, ${sqlLit(cOld)}, 3, 3, 0, 0, 100, 0, 100, 0, 0, 0, ${dayOldMs}),
      ('1999-12-10', ${sqlLit(pNew)}, ${sqlLit(cNew)}, 4, 3, 1, 0, 200, 0, 200, 0, 0, 0, ${dayNewMs});
    `);

    const ueIds = [newProbeId('ue1'), newProbeId('ue2'), newProbeId('ue3'), newProbeId('ue4')].sort();
    for (const ueid of ueIds) tracker.usageEventIds.add(ueid);
    await tracker.flushJournal();
    await d1.execute(`
      INSERT INTO usage_events (
        id, request_id, attempt_no, client_id, provider_id, credential_id,
        model_group_public_id, model_upstream_id, status, http_status, error_code,
        retryable, input_tokens, output_tokens, total_tokens, token_source, duration_ms, created_at
      ) VALUES
      (${sqlLit(ueIds[0]!)}, 'req_sum_old', 1, ${sqlLit(keyData.id)}, ${sqlLit(pOld)}, ${sqlLit(cOld)}, 'p1b-old', 'up', 'success', 200, NULL, 0, 10, 0, 10, 'provider_reported', 10, ${dayOldMs}),
      (${sqlLit(ueIds[1]!)}, 'req_sum_1', 1, ${sqlLit(keyData.id)}, ${sqlLit(pNew)}, ${sqlLit(cNew)}, 'p1b-new', 'up', 'success', 200, NULL, 0, 20, 0, 20, 'provider_reported', 10, ${tieTs}),
      (${sqlLit(ueIds[2]!)}, 'req_sum_2', 1, ${sqlLit(keyData.id)}, ${sqlLit(pNew)}, ${sqlLit(cNew)}, 'p1b-new', 'up', 'error', 502, 'provider_error', 1, 0, 0, 0, 'unavailable', 10, ${tieTs}),
      (${sqlLit(ueIds[3]!)}, 'req_sum_3', 1, ${sqlLit(keyData.id)}, ${sqlLit(pNew)}, ${sqlLit(cNew)}, 'p1b-new', 'up', 'success', 200, NULL, 0, 30, 0, 30, 'provider_reported', 10, ${tieTs});
    `);

    // Usage summary ?since= check across all 4 group_by options
    for (const gb of ['day', 'provider', 'credential', 'model'] as const) {
      const sumRes = await client.admin(
        'GET',
        `/admin/v1/usage/summary?group_by=${gb}&since=${sinceFilterMs}`,
      );
      assert(sumRes.status === 200, `usage/summary group_by=${gb} failed`);
      const items = (sumRes.json?.data as { items: Array<Record<string, unknown>> }).items;
      const serialized = JSON.stringify(items);
      assert(!serialized.includes('1999-12-01'), `${gb} leaked old 1999-12-01 row`);
      assert(!serialized.includes(pOld) && !serialized.includes(cOld) && !serialized.includes('p1b-old'), `${gb} leaked old provider/model`);
    }
    passed.push('usage_summary_since_all_group_bys');

    // Gateway requests pagination + filters
    const reqIds = [newProbeId('rq1'), newProbeId('rq2'), newProbeId('rq3'), newProbeId('rq4')].sort();
    for (const rid of reqIds) tracker.requestIds.add(rid);
    await tracker.flushJournal();
    await d1.execute(`
      INSERT INTO gateway_requests (
        id, client_id, model_requested, model_resolved, status,
        http_status, attempts, error_code, duration_ms, created_at
      ) VALUES
      (${sqlLit(reqIds[0]!)}, ${sqlLit(keyData.id)}, 'm-a', 'p1b-old', 'client_error', 404, 0, 'model_not_found', 5, ${dayOldMs}),
      (${sqlLit(reqIds[1]!)}, ${sqlLit(keyData.id)}, 'auto', 'p1b-new', 'provider_error', 502, 2, 'provider_error', 55, ${tieTs}),
      (${sqlLit(reqIds[2]!)}, ${sqlLit(keyData.id)}, 'auto', 'p1b-new', 'success', 200, 1, NULL, 40, ${tieTs}),
      (${sqlLit(reqIds[3]!)}, ${sqlLit(keyData.id)}, 'auto', 'p1b-new', 'success', 200, 1, NULL, 30, ${tieTs + 10});
    `);

    const rqFiltered = await client.admin(
      'GET',
      `/admin/v1/requests?status=success&client_id=${encodeURIComponent(keyData.id)}&model=p1b-new&since=${sinceFilterMs}&limit=1`,
    );
    assert(rqFiltered.status === 200, 'GET /requests filtered failed');
    const rqP1 = rqFiltered.json?.data as { items: Array<{ request_id: string }>; next_cursor: string | null };
    assert(rqP1.items[0]?.request_id === reqIds[3], 'Requests filter ordering mismatch');
    assert(rqP1.next_cursor !== null && rqP1.next_cursor.includes(':'), 'Missing composite next_cursor on /requests');
    const rqFiltered2 = await client.admin(
      'GET',
      `/admin/v1/requests?status=success&client_id=${encodeURIComponent(keyData.id)}&model=p1b-new&since=${sinceFilterMs}&limit=1&cursor=${encodeURIComponent(rqP1.next_cursor)}`,
    );
    const rqP2 = rqFiltered2.json?.data as { items: Array<{ request_id: string }>; next_cursor: string | null };
    assert(rqP2.items[0]?.request_id === reqIds[2] && rqP2.next_cursor === null, 'Requests page 2 cursor mismatch');

    const badReqStatus = await client.admin('GET', '/admin/v1/requests?status=bogus');
    assert(badReqStatus.status === 422, 'Expected 422 for invalid status filter');
    passed.push('requests_pagination_and_filters');

    // Composite (created_at, id) pagination across usage_events and audit_events ties
    const audIds = [newProbeId('ad1'), newProbeId('ad2'), newProbeId('ad3')].sort();
    for (const aid of audIds) tracker.auditIds.add(aid);
    await tracker.flushJournal();
    await d1.execute(`
      INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
      VALUES
      (${sqlLit(audIds[0]!)}, 'owner', 'key.update', 'gateway_client', ${sqlLit(keyData.id)}, '{}', ${tieTs}),
      (${sqlLit(audIds[1]!)}, 'owner', 'key.update', 'gateway_client', ${sqlLit(keyData.id)}, '{}', ${tieTs}),
      (${sqlLit(audIds[2]!)}, 'owner', 'key.update', 'gateway_client', ${sqlLit(keyData.id)}, '{}', ${tieTs});
    `);

    const pageCollect = async (base: string, targetIds: string[]): Promise<string[]> => {
      const collected: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 15; i += 1) {
        const path = cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base;
        const r = await client.admin('GET', path);
        assert(r.status === 200, `Pagination request failed on ${base}`);
        const d = r.json?.data as { items: Array<{ id: string }>; next_cursor: string | null };
        for (const item of d.items) {
          if (targetIds.includes(item.id)) collected.push(item.id);
        }
        if (d.next_cursor === null || collected.length >= targetIds.length) break;
        cursor = d.next_cursor;
      }
      return collected;
    };

    const collectedUe = await pageCollect('/admin/v1/usage/events?limit=2', ueIds);
    assert(collectedUe.length === ueIds.length && new Set(collectedUe).size === ueIds.length, 'Usage events same-ms tie skipped/duplicated');
    const collectedAud = await pageCollect('/admin/v1/audit?limit=2', audIds);
    assert(collectedAud.length === audIds.length && new Set(collectedAud).size === audIds.length, 'Audit events same-ms tie skipped/duplicated');
    const badCursor = await client.admin('GET', '/admin/v1/audit?cursor=123:');
    assert(badCursor.status === 422, 'Expected 422 on malformed composite cursor');
    passed.push('composite_cursor_pagination');

    // C4: PATCH /keys/:id + revoked key re-enable 409 guard
    const kDisable = await client.admin('PATCH', `/admin/v1/keys/${keyData.id}`, {
      label: 'p1b-renamed',
      rate_limit_per_min: 120,
      enabled: false,
    });
    assert(kDisable.status === 200, 'PATCH /keys/:id disable failed');
    assert((kDisable.json?.data as Record<string, unknown>).enabled === false, 'Key did not disable');
    assert(!JSON.stringify(kDisable.json).includes('key_hash'), 'Key DTO leaked key_hash');
    assert((await client.gateway('GET', '/v1/models', keyData.key)).status === 401, 'Disabled key must fail /v1/models');

    tracker.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await tracker.flushJournal();
    const kEnable = await client.admin('PATCH', `/admin/v1/keys/${keyData.id}`, { enabled: true });
    assert(kEnable.status === 200, 'PATCH /keys/:id re-enable failed');
    assert((await client.gateway('GET', '/v1/models', keyData.key)).status === 200, 'Re-enabled non-revoked key failed /v1/models');
    await tracker.recordPostMutationKvSnapshot('models:public:v1');
    await tracker.flushJournal();

    const kRevoke = await client.admin('POST', `/admin/v1/keys/${keyData.id}/revoke`);
    assert(kRevoke.status === 200, 'Key revoke failed');
    const kRevokedPatch = await client.admin('PATCH', `/admin/v1/keys/${keyData.id}`, { enabled: true });
    assert(kRevokedPatch.status === 409, `Expected 409 re-enabling revoked key, got ${kRevokedPatch.status}`);
    passed.push('key_update_and_revoked_guard');

    // C5: Provider last_failure_at + POST /providers/:id/reset-health
    tracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    await tracker.flushJournal();
    const pResetRes = await client.admin('POST', '/admin/v1/providers', {
      name: newProbeId('PrvReset'),
      base_url: 'https://api.example.com/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    assert(pResetRes.status === 201, 'Create reset test provider failed');
    const resetProvId = String((pResetRes.json?.data as Record<string, unknown>).id);
    tracker.providerIds.add(resetProvId);
    await tracker.flushJournal();

    const failTs = Date.now() - 2000;
    await d1.execute(`
      UPDATE providers SET
        health_status = 'cooldown',
        consecutive_failures = 3,
        circuit_open_until = ${Date.now() + 120_000},
        last_error_code = 'provider_error',
        last_failure_at = ${failTs}
      WHERE id = ${sqlLit(resetProvId)};
    `);
    const pBefore = await client.admin('GET', `/admin/v1/providers/${resetProvId}`);
    assert((pBefore.json?.data as Record<string, unknown>).last_failure_at === failTs, 'last_failure_at missing from ProviderDto');

    const resetDone = await client.admin('POST', `/admin/v1/providers/${resetProvId}/reset-health`);
    assert(resetDone.status === 200, 'POST /providers/:id/reset-health failed');
    const rd = resetDone.json?.data as Record<string, unknown>;
    assert(
      rd.health_status === 'unknown' &&
        rd.consecutive_failures === 0 &&
        rd.circuit_open_until === null &&
        rd.last_failure_at === null,
      'Provider health reset state mismatch',
    );
    passed.push('provider_reset_health_and_last_failure_at');

    // C6: generic_http unsupported /test (provider & credential)
    const pGen = await client.admin('POST', '/admin/v1/providers', {
      name: newProbeId('PrvGen'),
      base_url: 'https://custom.example.com',
      adapter_type: 'generic_http',
      auth_type: 'custom_header',
      auth_header_name: 'x-api-key',
    });
    assert(pGen.status === 201, 'Create generic_http provider failed');
    const genProvId = String((pGen.json?.data as Record<string, unknown>).id);
    tracker.providerIds.add(genProvId);

    const cGen = await client.admin('POST', `/admin/v1/providers/${genProvId}/credentials`, {
      label: 'gen-probe',
      secret: 'probe-secret-value-1234',
    });
    assert(cGen.status === 201, 'Create generic_http credential failed');
    const genCredId = String((cGen.json?.data as Record<string, unknown>).id);
    tracker.credentialIds.add(genCredId);
    await tracker.flushJournal();

    const pGenTest = await client.admin('POST', `/admin/v1/providers/${genProvId}/test`);
    const cGenTest = await client.admin('POST', `/admin/v1/credentials/${genCredId}/test`);
    for (const r of [pGenTest, cGenTest]) {
      assert(r.status === 200, 'Expected 200 on unsupported generic_http test');
      const d = r.json?.data as Record<string, unknown>;
      assert(d.ok === false && d.supported === false && d.outcome === 'unsupported', 'Expected non-mutating unsupported outcome');
    }
    const genCredAfter = await d1.query<{ health_status: string; last_tested_at: number | null }>(
      `SELECT health_status, last_tested_at FROM credentials WHERE id = ${sqlLit(genCredId)};`,
    );
    assert(genCredAfter[0]?.health_status === 'unknown' && genCredAfter[0]?.last_tested_at === null, 'generic_http mutated credential health');
    passed.push('generic_http_non_mutating_test');

    // C7: Hosting worker_subrequests_daily
    if (options.enableAnalyticsRefreshTest) {
      const beforeRows = await d1.query<{ id: string }>(`SELECT id FROM hosting_metrics;`);
      const beforeIdSet = new Set(beforeRows.map((r) => String(r.id)));
      tracker.markHostingRefreshInFlight(beforeIdSet);
      await tracker.flushJournal();
      const hRef = await client.admin('POST', '/admin/v1/hosting/refresh');
      assert(hRef.status === 200, 'POST /hosting/refresh failed');
      const refData = (hRef.json?.data ?? {}) as {
        refresh?: { updated?: boolean; reason?: string };
        report?: Record<string, { value?: number | null; observed_at?: number | null }>;
      };
      const deltaRows = (
        await d1.query<{
          id: string;
          metric_name: string;
          metric_value: number | null;
          status: string;
          source: string;
          coverage: string;
          observed_at: number;
        }>(`SELECT id, metric_name, metric_value, status, source, coverage, observed_at FROM hosting_metrics;`)
      ).filter((r) => !beforeIdSet.has(String(r.id)));

      if (refData.refresh?.updated === true) {
        const expectedPairs: Array<[string, { value?: number | null; observed_at?: number | null } | undefined]> = [
          ['worker_requests_daily', refData.report?.worker_requests],
          ['worker_errors_daily', refData.report?.worker_errors],
          ['worker_subrequests_daily', refData.report?.worker_subrequests_daily],
          ['worker_cpu_p50_us', refData.report?.worker_cpu_p50_us],
        ];
        const expectedMetrics = expectedPairs.filter(
          ([, env]) => env && typeof env.value === 'number' && typeof env.observed_at === 'number',
        );
        const matchedIds: string[] = [];
        const matchedRowIds = new Set<string>();
        for (const [metricName, env] of expectedMetrics) {
          const candidates = deltaRows.filter(
            (r) =>
              r.metric_name === metricName &&
              Number(r.metric_value) === Number(env!.value) &&
              Number(r.observed_at) === Number(env!.observed_at) &&
              r.status === 'cloudflare_reported' &&
              r.source === 'cloudflare_api' &&
              r.coverage === 'account_wide',
          );
          if (candidates.length !== 1) {
            throw new Error(
              `HOSTING_METRIC_OWNERSHIP_UNCERTAIN: Expected exactly 1 matching row for "${metricName}", found ${candidates.length} across ${deltaRows.length} delta rows; refusing uncertain cleanup.`,
            );
          }
          const id = String(candidates[0]!.id);
          matchedIds.push(id);
          matchedRowIds.add(id);
        }
        const unattributed = deltaRows.filter((r) => !matchedRowIds.has(String(r.id)));
        if (unattributed.length > 0) {
          throw new Error(
            `HOSTING_METRIC_OWNERSHIP_UNCERTAIN: Found ${unattributed.length} concurrent/unattributed hosting_metrics row(s) created during analytics refresh; failing closed without deleting uncertain records.`,
          );
        }
        for (const id of matchedIds) tracker.hostingMetricIds.add(id);
      }
      tracker.clearHostingRefreshInFlight();
      await tracker.flushJournal();
      analyticsRefreshExecuted = true;
    } else {
      const hmtId = newProbeId('hmt');
      tracker.hostingMetricIds.add(hmtId);
      await tracker.flushJournal();
      await d1.execute(`
        INSERT INTO hosting_metrics (
          id, metric_name, metric_value, unit, status, source, coverage,
          period_start, period_end, observed_at, note
        ) VALUES (
          ${sqlLit(hmtId)}, 'worker_subrequests_daily', 321, 'subrequests',
          'cloudflare_reported', 'cloudflare_api', 'account_wide',
          ${Date.now() - 3600_000}, ${Date.now()}, ${Date.now()}, 'p1b_staging_probe'
        );
      `);
    }
    const hosting = await client.admin('GET', '/admin/v1/hosting');
    assert(hosting.status === 200, 'GET /hosting failed');
    const ws = (hosting.json?.data as Record<string, unknown>).worker_subrequests_daily as Record<string, unknown>;
    assert(ws && typeof ws.source === 'string' && typeof ws.status === 'string', 'Missing worker_subrequests_daily MetricEnvelope');
    if (!options.enableAnalyticsRefreshTest) {
      assert(ws.value === 321 && ws.unit === 'subrequests', 'Seeded worker_subrequests_daily value mismatch');
    }
    passed.push('hosting_worker_subrequests_daily');

    return { passed, analyticsRefreshExecuted };
  } finally {
    await tracker.cleanupAll();
  }
}
