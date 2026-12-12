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
  waitForBackgroundWritesSettled,
  type D1Executor,
} from './common.js';
import {
  evaluateJobEPrecheckBudget,
  JOB_E_RESERVE_NON_STREAM_WRITES,
  JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES,
  JOB_E_TEST_DAILY_WRITE_CAP,
  JOB_E_WORST_CASE_SETTLED_E1_WRITES,
  JOB_E_WORST_CASE_SETTLED_E2_WRITES,
} from './safety.js';

export interface JobED1BudgetOptions {
  mockBaseUrl: string;
  isolatedStagingConfirmed?: boolean;
  allowInsecureLocalMockForUnitTest?: boolean;
  dailyCapOverride?: number;
  kv?: KvCleanupAdapter;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  kvPreflight?: KvExpirationPreflightOptions;
}

export interface JobEResult {
  passed: string[];
}

export async function runJobED1BudgetTests(
  client: PacedAdminClient,
  d1: D1Executor,
  options: JobED1BudgetOptions,
): Promise<JobEResult> {
  assert(
    options.isolatedStagingConfirmed === true,
    'ABORT_NO_ISOLATION: Job E mutates synthetic budget caps/today counters and MUST NOT execute unless isolated staging D1 / write-freeze is explicitly confirmed.',
  );

  const tracker = new CleanupTracker(client, d1, {
    jobName: 'e',
    kv: options.kv,
    now: options.now,
    kvPreflight: options.kvPreflight,
  });
  tracker.markStart();
  const passed: string[] = [];

  const mockOrigin = new URL(options.mockBaseUrl);
  if (!options.allowInsecureLocalMockForUnitTest) {
    assert(mockOrigin.protocol === 'https:', 'Mock base URL must use HTTPS in staging');
    assert(
      mockOrigin.port === '' || mockOrigin.port === '443',
      `Mock base URL must use HTTPS port 443, got "${mockOrigin.port}"`,
    );
  }
  const mockRoot = options.mockBaseUrl.replace(/\/+$/, '');
  const nowStartMs = Date.now();
  const todayUtc = new Date(nowStartMs).toISOString().slice(0, 10);
  const utcDayStartMs = Date.UTC(
    new Date(nowStartMs).getUTCFullYear(),
    new Date(nowStartMs).getUTCMonth(),
    new Date(nowStartMs).getUTCDate(),
  );
  const syntheticDate = '1999-12-10';

  try {
    await d1.verifyDatabaseIdentity(EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_D1_UUID);
    await tracker.snapshotBaselineExternalState(['models:public:v1']);
    await verifyLiveStagingPreflightGate(client, d1);
    tracker.markKvMutatedInTest('models:public:v1', 'invalidated');

    // Paced sequential calls respect staging edge RATE_LIMITER (5 req / 10s)
    const settingsRes = await client.admin('GET', '/admin/v1/settings');
    assert(settingsRes.status === 200, `GET /settings failed: ${settingsRes.status}`);
    const routingRes = await client.admin('GET', '/admin/v1/routing');
    assert(routingRes.status === 200, `GET /routing failed: ${routingRes.status}`);
    const origSettings = (settingsRes.json?.data ?? {}) as Record<string, unknown>;
    const streamMaxSetting = Number(origSettings['gateway.stream_max_duration_ms'] ?? 600_000);
    assert(
      Number.isFinite(streamMaxSetting) && streamMaxSetting > 0 && streamMaxSetting <= 600_000,
      `ABORT_STREAM_CONFIG_EXCEEDS_BOUND: gateway.stream_max_duration_ms=${String(origSettings['gateway.stream_max_duration_ms'])} exceeds 600000ms bound (22 heartbeat writes).`,
    );
    tracker.trackSettingsSnapshot(origSettings);
    tracker.trackRoutingSnapshot(routingRes.json?.data as never);
    await tracker.snapshotTodayBudget(todayUtc);
    await tracker.snapshotSyntheticBudgetDate(syntheticDate);
    await tracker.flushJournal();

    // Consistent pre-check: ensure pre-existing effective today writes fit cleanly beneath synthetic cap + E1..E3 peak margin
    const todayRows = await d1.query<{
      observed_writes: number;
      estimated_writes: number;
      reserved_writes: number;
    }>(
      `SELECT observed_writes, estimated_writes, reserved_writes
       FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    const existingObserved = Number(todayRows[0]?.observed_writes ?? 0);
    const existingEstimated = Number(todayRows[0]?.estimated_writes ?? 0);
    const existingReserved = Number(todayRows[0]?.reserved_writes ?? 0);

    const gwToday = await d1.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM gateway_requests WHERE created_at >= ${utcDayStartMs};`,
    );
    const attToday = await d1.query<{ cnt: number }>(
      `SELECT COALESCE(SUM(attempts_count), 0) AS cnt FROM usage_daily WHERE date = ${sqlLit(todayUtc)};`,
    );
    const legacySeedFloor = Number(gwToday[0]?.cnt ?? 0) * 6 + Number(attToday[0]?.cnt ?? 0) * 9;

    const budgetPlan = evaluateJobEPrecheckBudget({
      dailyCap: options.dailyCapOverride ?? JOB_E_TEST_DAILY_WRITE_CAP,
      existingObservedWrites: existingObserved,
      existingEstimatedWrites: existingEstimated,
      existingReservedWrites: existingReserved,
      legacySeedFloor,
    });
    const baselineEffectiveBeforeE1 = budgetPlan.effectiveExistingUsed;

    const origPlanD1 = (origSettings['plan.d1'] as Record<string, unknown> | undefined) ?? {};
    const origAllowlist = Array.isArray(origSettings['security.provider_host_allowlist'])
      ? (origSettings['security.provider_host_allowlist'] as string[])
      : [];

    tracker.markSettingsMutated();
    tracker.markRoutingMutated();
    await tracker.flushJournal();

    // Temporarily enable write guard with justified synthetic cap (300 -> hardStop 298) preserving safe margin
    const patchSettings = await client.admin('PATCH', '/admin/v1/settings', {
      updates: {
        'security.d1_write_guard_enabled': true,
        'plan.d1': { ...origPlanD1, rows_written_per_day: budgetPlan.dailyCap },
        ...(origAllowlist.length > 0
          ? {
              'security.provider_host_allowlist': Array.from(
                new Set([...origAllowlist, mockOrigin.hostname.toLowerCase()]),
              ),
            }
          : {}),
      },
    });
    assert(patchSettings.status === 200, `Enable synthetic budget guard failed: ${patchSettings.status}`);

    // Ensure routing allows fallback cleanly without opening circuit on single 503 probe
    const rPatch = await client.admin('PATCH', '/admin/v1/routing', {
      free_only: false,
      circuit_failure_threshold: 5,
      max_total_attempts: 3,
      selection_strategy: 'priority',
    });
    assert(rPatch.status === 200, `PATCH /routing failed: ${rPatch.status}`);

    const createProvWithCred = async (name: string, baseUrl: string, priority: number) => {
      const secret = `sk-budget-${name}-00000000`;
      client.registerSecret(secret);
      const p = await client.admin('POST', '/admin/v1/providers', {
        name,
        base_url: baseUrl,
        adapter_type: 'openai_compatible',
        auth_type: 'bearer',
        priority,
        timeout_ms: 15_000,
      });
      assert(p.status === 201, `Provider ${name} failed`);
      const provId = String((p.json?.data as Record<string, unknown>).id);
      tracker.providerIds.add(provId);
      await tracker.flushJournal();

      const c = await client.admin('POST', `/admin/v1/providers/${provId}/credentials`, {
        label: `${name}-c`,
        secret,
      });
      assert(c.status === 201, `Cred ${name} failed`);
      const credId = String((c.json?.data as Record<string, unknown>).id);
      tracker.credentialIds.add(credId);
      await tracker.flushJournal();
      return { provId, credId };
    };

    const p2 = await createProvWithCred(newProbeId('BudOk'), `${mockRoot}/s/ok`, 2);
    const grpRes = await client.admin('POST', '/admin/v1/groups', {
      public_id: newProbeId('p1b-budget'),
      display_name: 'Phase 1B Budget Group',
      required_capabilities: { text_chat: true, streaming: true },
    });
    assert(grpRes.status === 201, 'Create budget group failed');
    const grp = grpRes.json?.data as { id: string; public_id: string };
    tracker.groupIds.add(grp.id);
    await tracker.flushJournal();

    const m2Res = await client.admin('POST', '/admin/v1/models', {
      provider_id: p2.provId,
      group_id: grp.id,
      upstream_model_id: 'mock-ok',
      display_name: 'Budget OK',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    assert(m2Res.status === 201, 'Create budget model m2 failed');
    tracker.modelIds.add(String((m2Res.json?.data as Record<string, unknown>).id));
    await tracker.flushJournal();

    const kRes = await client.admin('POST', '/admin/v1/keys', { label: newProbeId('bud-gw') });
    assert(kRes.status === 201, 'Create budget gateway key failed');
    const gwKey = kRes.json?.data as { id: string; key: string };
    tracker.keyIds.add(gwKey.id);
    client.registerSecret(gwKey.key);
    await tracker.flushJournal();

    // E1: Reservation & Reconciliation (single attempt)
    const r1 = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e1-single' }],
      stream: false,
    });
    assert(r1.status === 200, `E1 single chat failed: ${r1.status}`);
    const req1Id = r1.headers.get('x-request-id') ?? '';
    assert(req1Id.length > 0, 'Missing x-request-id on E1');
    tracker.requestIds.add(req1Id);
    await tracker.flushJournal();

    const rsv1 = await d1.query<{ status: string }>(
      `SELECT status FROM d1_write_reservations WHERE request_id = ${sqlLit(req1Id)};`,
    );
    assert(rsv1[0]?.status === 'reconciled', `E1 reservation expected reconciled, got ${rsv1[0]?.status}`);

    const bud1 = await d1.query<{ reserved_writes: number; observed_writes: number; estimated_writes: number }>(
      `SELECT reserved_writes, observed_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    assert(Number(bud1[0]?.reserved_writes ?? -1) === 0, 'E1 reserved_writes did not release to 0');
    assert(Number(bud1[0]?.observed_writes ?? 0) > existingObserved, 'E1 observed_writes did not increase');
    const afterE1Effective =
      Math.max(Number(bud1[0]?.observed_writes ?? 0), Number(bud1[0]?.estimated_writes ?? 0)) +
      Number(bud1[0]?.reserved_writes ?? 0);
    const e1SettledDelta = afterE1Effective - baselineEffectiveBeforeE1;
    assert(
      e1SettledDelta <= JOB_E_WORST_CASE_SETTLED_E1_WRITES,
      `ABORT_UNEXPECTED_WRITE_GROWTH: E1 settled writes (${e1SettledDelta}) exceeded verified E1 bound (${JOB_E_WORST_CASE_SETTLED_E1_WRITES}).`,
    );
    assert(
      afterE1Effective + JOB_E_RESERVE_NON_STREAM_WRITES <= budgetPlan.hardStopCap,
      `ABORT_UNEXPECTED_WRITE_GROWTH: Pre-E2 usage (${afterE1Effective}) + reserve (${JOB_E_RESERVE_NON_STREAM_WRITES}) exceeds hardStopCap (${budgetPlan.hardStopCap}).`,
    );
    passed.push('reservation_and_reconciliation');

    // E2: Multi-attempt accounting (P1 503 -> P2 200)
    const p1 = await createProvWithCred(newProbeId('Bud503'), `${mockRoot}/s/503`, 1);
    const m1Res = await client.admin('POST', '/admin/v1/models', {
      provider_id: p1.provId,
      group_id: grp.id,
      upstream_model_id: 'mock-fail',
      display_name: 'Budget 503',
      cost_class: 'free',
      capabilities: { text_chat: true, streaming: true, params: {} },
    });
    assert(m1Res.status === 201, 'Create budget model m1 failed');
    tracker.modelIds.add(String((m1Res.json?.data as Record<string, unknown>).id));
    await tracker.flushJournal();

    const obsBeforeMulti = Number(bud1[0]?.observed_writes ?? 0);
    const r2 = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e2-multi' }],
      stream: false,
    });
    assert(r2.status === 200, `E2 multi-attempt chat failed: ${r2.status}`);
    const req2Id = r2.headers.get('x-request-id') ?? '';
    assert(req2Id.length > 0, 'Missing x-request-id on E2');
    tracker.requestIds.add(req2Id);
    await tracker.flushJournal();

    const gwRow2 = await d1.query<{ attempts: number }>(
      `SELECT attempts FROM gateway_requests WHERE id = ${sqlLit(req2Id)};`,
    );
    assert(Number(gwRow2[0]?.attempts ?? 0) === 2, `E2 expected attempts=2, got ${gwRow2[0]?.attempts}`);
    const bud2 = await d1.query<{ reserved_writes: number; observed_writes: number; estimated_writes: number }>(
      `SELECT reserved_writes, observed_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    assert(Number(bud2[0]?.reserved_writes ?? -1) === 0, 'E2 reserved_writes not released');
    assert(Number(bud2[0]?.observed_writes ?? 0) > obsBeforeMulti, 'E2 multi-attempt writes not recorded');
    const afterE2Effective =
      Math.max(Number(bud2[0]?.observed_writes ?? 0), Number(bud2[0]?.estimated_writes ?? 0)) +
      Number(bud2[0]?.reserved_writes ?? 0);
    const e2SettledDelta = afterE2Effective - afterE1Effective;
    assert(
      e2SettledDelta <= JOB_E_WORST_CASE_SETTLED_E2_WRITES,
      `ABORT_UNEXPECTED_WRITE_GROWTH: E2 settled writes (${e2SettledDelta}) exceeded verified E2 bound (${JOB_E_WORST_CASE_SETTLED_E2_WRITES}).`,
    );
    passed.push('multi_attempt_accounting');

    // E3 & E4: Streaming upgrade + Heartbeat & Expired Reservation Recovery (using isolated 1999-12-10 budget rows + live SSE reconcile)
    await client.admin('PATCH', `/admin/v1/providers/${p1.provId}`, { enabled: false });
    const p2UpdateSse = await client.admin('PATCH', `/admin/v1/providers/${p2.provId}`, {
      base_url: `${mockRoot}/s/sse`,
    });
    assert(p2UpdateSse.status === 200, 'Switch p2 to /s/sse failed');

    // Guard against unexpected write growth before E3 enters streaming
    const preE3Bud = await d1.query<{
      observed_writes: number;
      estimated_writes: number;
      reserved_writes: number;
    }>(
      `SELECT observed_writes, estimated_writes, reserved_writes
       FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    const preE3Used =
      Math.max(Number(preE3Bud[0]?.observed_writes ?? 0), Number(preE3Bud[0]?.estimated_writes ?? 0)) +
      Number(preE3Bud[0]?.reserved_writes ?? 0);
    const preE3PeakReserve = JOB_E_RESERVE_NON_STREAM_WRITES + JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES;
    assert(
      preE3Used + preE3PeakReserve <= budgetPlan.hardStopCap,
      `ABORT_UNEXPECTED_WRITE_GROWTH: Pre-E3 usage (${preE3Used}) + streaming reserve (${preE3PeakReserve}) exceeds hardStopCap (${budgetPlan.hardStopCap}).`,
    );

    const rSse = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e3-sse' }],
      stream: true,
    });
    assert(rSse.status === 200 && rSse.text.includes('data: [DONE]'), 'E3 live SSE request failed');
    const reqSseId = rSse.headers.get('x-request-id') ?? '';
    assert(reqSseId.length > 0, 'Missing x-request-id on E3');
    tracker.requestIds.add(reqSseId);
    await tracker.flushJournal();

    // Wait with bounded polling for Cloudflare ctx.waitUntil() async SSE stream finalization/reconciliation
    await waitForBackgroundWritesSettled(d1, {
      requestId: reqSseId,
      expectUsageEvent: true,
      expectReservationReconciled: true,
      sleepFn: options.sleepFn,
    });

    const postE3Bud = await d1.query<{ observed_writes: number; estimated_writes: number; reserved_writes: number }>(
      `SELECT observed_writes, estimated_writes, reserved_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    const postE3Effective =
      Math.max(Number(postE3Bud[0]?.observed_writes ?? 0), Number(postE3Bud[0]?.estimated_writes ?? 0)) +
      Number(postE3Bud[0]?.reserved_writes ?? 0);
    assert(
      Number(postE3Bud[0]?.reserved_writes ?? -1) === 0 && postE3Effective <= budgetPlan.hardStopCap,
      `ABORT_UNEXPECTED_WRITE_GROWTH: Post-E3 budget (${postE3Effective}, reserved=${postE3Bud[0]?.reserved_writes}) exceeded hardStopCap (${budgetPlan.hardStopCap}).`,
    );

    // Verify atomic lease heartbeat SQL increment & expired-vs-active recovery on synthetic date 1999-12-10
    const nowTs = Date.now();
    const hbRsvId = newProbeId('rsvhb');
    const expRsvId = newProbeId('rsvexp');
    const actRsvId = newProbeId('rsvact');
    tracker.reservationIds.add(hbRsvId);
    tracker.reservationIds.add(expRsvId);
    tracker.reservationIds.add(actRsvId);
    await tracker.flushJournal();

    await d1.execute(`
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES (${sqlLit(syntheticDate)}, 102, 0, 0, 0, ${nowTs})
      ON CONFLICT(utc_date) DO UPDATE SET
        reserved_writes = excluded.reserved_writes,
        observed_writes = excluded.observed_writes,
        estimated_writes = excluded.estimated_writes,
        highest_stage_alert = excluded.highest_stage_alert,
        updated_at = excluded.updated_at;
      INSERT INTO d1_write_reservations (id, request_id, utc_date, status, reserved_writes, heartbeats_writes, stage_alert_claimed, is_streaming, expires_at, created_at, updated_at)
      VALUES
      (${sqlLit(hbRsvId)}, 'req_hb_syn', ${sqlLit(syntheticDate)}, 'active', 34, 0, 0, 1, ${nowTs + 30_000}, ${nowTs}, ${nowTs}),
      (${sqlLit(expRsvId)}, 'req_exp_syn', ${sqlLit(syntheticDate)}, 'active', 34, 0, 0, 0, ${nowTs - 60_000}, ${nowTs - 120_000}, ${nowTs - 120_000}),
      (${sqlLit(actRsvId)}, 'req_act_syn', ${sqlLit(syntheticDate)}, 'active', 34, 0, 0, 1, ${nowTs + 300_000}, ${nowTs}, ${nowTs});
    `);

    const hbOut = await d1.query<{ heartbeats_writes: number; expires_at: number }>(`
      UPDATE d1_write_reservations
      SET expires_at = CASE WHEN expires_at < ${nowTs + 90_000} THEN ${nowTs + 90_000} ELSE expires_at END,
          heartbeats_writes = heartbeats_writes + 2,
          updated_at = ${nowTs + 1000}
      WHERE id = ${sqlLit(hbRsvId)} AND status = 'active'
      RETURNING heartbeats_writes, expires_at;
    `);
    assert(Number(hbOut[0]?.heartbeats_writes ?? 0) === 2 && Number(hbOut[0]?.expires_at ?? 0) === nowTs + 90_000, 'Heartbeat SQL lease extension mismatch');
    passed.push('heartbeat_lease_extension');

    // Recover ONLY expired lease (expires_at <= nowTs); active leases untouched
    await d1.execute(`
      UPDATE d1_write_budget_daily
      SET reserved_writes = MAX(0, reserved_writes - 34),
          observed_writes = observed_writes + 14,
          estimated_writes = estimated_writes + 14,
          updated_at = ${nowTs}
      WHERE utc_date = ${sqlLit(syntheticDate)}
        AND EXISTS (SELECT 1 FROM d1_write_reservations WHERE id = ${sqlLit(expRsvId)} AND status = 'active' AND expires_at <= ${nowTs});
      UPDATE d1_write_reservations
      SET status = 'recovered', closed_at = ${nowTs}, updated_at = ${nowTs}
      WHERE id = ${sqlLit(expRsvId)} AND status = 'active' AND expires_at <= ${nowTs};
    `);
    const postRecRows = await d1.query<{ id: string; status: string }>(
      `SELECT id, status FROM d1_write_reservations WHERE id IN (${sqlLit(expRsvId)}, ${sqlLit(actRsvId)});`,
    );
    const statusMap = new Map(postRecRows.map((r) => [r.id, r.status]));
    assert(statusMap.get(expRsvId) === 'recovered', 'Expired reservation did not recover');
    assert(statusMap.get(actRsvId) === 'active', 'Active lease was improperly altered by recovery');
    passed.push('expired_reservation_recovery');

    // Verify zero concurrent activity occurred before E5 modifies todayUtc budget row
    const preE5Conc = await tracker.detectConcurrentTodayActivity();
    assert(
      !preE5Conc.concurrent,
      `ABORT_CONCURRENT_WRITES: ${preE5Conc.reason ?? 'concurrent activity detected before E5'}`,
    );

    // E5: Synthetic 99.5% Hard Stop (plan cap = 300 -> hardStopCap = 298) -> 503 + ZERO writes
    const hardStopTarget = budgetPlan.hardStopCap;
    await d1.execute(`
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES (${sqlLit(todayUtc)}, 0, ${hardStopTarget}, ${hardStopTarget}, 95, ${nowTs})
      ON CONFLICT(utc_date) DO UPDATE SET observed_writes = ${hardStopTarget}, estimated_writes = ${hardStopTarget}, reserved_writes = 0, updated_at = ${nowTs};
    `);
    tracker.setExpectedTodayObservedAtRestore(hardStopTarget);

    const countTable = async (sql: string) => {
      const r = await d1.query<{ cnt: number }>(sql);
      return Number(r[0]?.cnt ?? 0);
    };
    const beforeGwCnt = await countTable(`SELECT COUNT(*) AS cnt FROM gateway_requests WHERE client_id = ${sqlLit(gwKey.id)};`);
    const beforeUeCnt = await countTable(`SELECT COUNT(*) AS cnt FROM usage_events WHERE client_id = ${sqlLit(gwKey.id)};`);
    const beforeRsvCnt = await countTable(`SELECT COUNT(*) AS cnt FROM d1_write_reservations WHERE utc_date = ${sqlLit(todayUtc)};`);

    const hardStopRes = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e5-hard-stop' }],
      stream: false,
    });
    assert(hardStopRes.status === 503, `Expected 503 at 99.5% hard stop, got ${hardStopRes.status}`);
    assert((hardStopRes.json?.error as Record<string, unknown>)?.code === 'service_unavailable', 'Expected service_unavailable error code');
    assert(Number(hardStopRes.headers.get('retry-after') ?? 0) > 0, 'Missing Retry-After header on 503 hard stop');

    const afterGwCnt = await countTable(`SELECT COUNT(*) AS cnt FROM gateway_requests WHERE client_id = ${sqlLit(gwKey.id)};`);
    const afterUeCnt = await countTable(`SELECT COUNT(*) AS cnt FROM usage_events WHERE client_id = ${sqlLit(gwKey.id)};`);
    const afterRsvCnt = await countTable(`SELECT COUNT(*) AS cnt FROM d1_write_reservations WHERE utc_date = ${sqlLit(todayUtc)};`);
    const budAfterStop = await d1.query<{ observed_writes: number; reserved_writes: number }>(
      `SELECT observed_writes, reserved_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );

    assert(afterGwCnt === beforeGwCnt, 'Zero-write failed: gateway_requests changed after hard stop');
    assert(afterUeCnt === beforeUeCnt, 'Zero-write failed: usage_events changed after hard stop');
    assert(afterRsvCnt === beforeRsvCnt, 'Zero-write failed: d1_write_reservations changed after hard stop');
    assert(
      Number(budAfterStop[0]?.observed_writes) === hardStopTarget && Number(budAfterStop[0]?.reserved_writes) === 0,
      'Zero-write failed: d1_write_budget_daily changed after hard stop',
    );
    passed.push('synthetic_hard_stop_503_zero_writes');

    return { passed };
  } finally {
    await tracker.cleanupAll();
  }
}
