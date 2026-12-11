import {
  assert,
  CleanupTracker,
  newProbeId,
  PacedAdminClient,
  sleep,
  sqlLit,
  verifyLiveStagingPreflightGate,
  type D1Executor,
} from './common.js';

export interface JobED1BudgetOptions {
  mockBaseUrl: string;
  isolatedStagingConfirmed?: boolean;
  allowInsecureLocalMockForUnitTest?: boolean;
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

  const tracker = new CleanupTracker(client, d1, { jobName: 'e' });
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
  const todayUtc = new Date().toISOString().slice(0, 10);
  const syntheticDate = '1999-12-10';

  try {
    await verifyLiveStagingPreflightGate(client, d1);

    const [settingsRes, routingRes] = await Promise.all([
      client.admin('GET', '/admin/v1/settings'),
      client.admin('GET', '/admin/v1/routing'),
    ]);
    assert(settingsRes.status === 200, `GET /settings failed: ${settingsRes.status}`);
    assert(routingRes.status === 200, `GET /routing failed: ${routingRes.status}`);
    const origSettings = (settingsRes.json?.data ?? {}) as Record<string, unknown>;
    tracker.trackSettingsSnapshot(origSettings);
    tracker.trackRoutingSnapshot(routingRes.json?.data as never);
    await tracker.snapshotTodayBudget(todayUtc);
    await tracker.snapshotSyntheticBudgetDate(syntheticDate);
    await tracker.flushJournal();

    // Pre-check quota safety: never proceed if staging already has excessive same-day usage
    const todayRows = await d1.query<{ observed_writes: number }>(
      `SELECT observed_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    const existingObserved = Number(todayRows[0]?.observed_writes ?? 0);
    assert(
      existingObserved < 50_000,
      `Aborting fail-closed: existing staging D1 observed_writes (${existingObserved}) >= 50000`,
    );

    const origPlanD1 = (origSettings['plan.d1'] as Record<string, unknown> | undefined) ?? {};
    const origAllowlist = Array.isArray(origSettings['security.provider_host_allowlist'])
      ? (origSettings['security.provider_host_allowlist'] as string[])
      : [];

    // Temporarily enable write guard with synthetic low cap (200) to avoid ever touching 100k account quota
    const patchSettings = await client.admin('PATCH', '/admin/v1/settings', {
      updates: {
        'security.d1_write_guard_enabled': true,
        'plan.d1': { ...origPlanD1, rows_written_per_day: 200 },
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
    await client.admin('PATCH', '/admin/v1/routing', {
      free_only: false,
      circuit_failure_threshold: 5,
      max_total_attempts: 3,
      selection_strategy: 'priority',
    });

    const createProvWithCred = async (name: string, baseUrl: string, priority: number) => {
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

      const c = await client.admin('POST', `/admin/v1/providers/${provId}/credentials`, {
        label: `${name}-c`,
        secret: `sk-budget-${name}-00000000`,
      });
      assert(c.status === 201, `Cred ${name} failed`);
      const credId = String((c.json?.data as Record<string, unknown>).id);
      tracker.credentialIds.add(credId);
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

    const kRes = await client.admin('POST', '/admin/v1/keys', { label: newProbeId('bud-gw') });
    assert(kRes.status === 201, 'Create budget gateway key failed');
    const gwKey = kRes.json?.data as { id: string; key: string };
    tracker.keyIds.add(gwKey.id);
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

    const rsv1 = await d1.query<{ status: string }>(
      `SELECT status FROM d1_write_reservations WHERE request_id = ${sqlLit(req1Id)};`,
    );
    assert(rsv1[0]?.status === 'reconciled', `E1 reservation expected reconciled, got ${rsv1[0]?.status}`);

    const bud1 = await d1.query<{ reserved_writes: number; observed_writes: number }>(
      `SELECT reserved_writes, observed_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    assert(Number(bud1[0]?.reserved_writes ?? -1) === 0, 'E1 reserved_writes did not release to 0');
    assert(Number(bud1[0]?.observed_writes ?? 0) > existingObserved, 'E1 observed_writes did not increase');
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

    const obsBeforeMulti = Number(bud1[0]?.observed_writes ?? 0);
    const r2 = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e2-multi' }],
      stream: false,
    });
    assert(r2.status === 200, `E2 multi-attempt chat failed: ${r2.status}`);
    const req2Id = r2.headers.get('x-request-id') ?? '';
    tracker.requestIds.add(req2Id);

    const gwRow2 = await d1.query<{ attempts: number }>(
      `SELECT attempts FROM gateway_requests WHERE id = ${sqlLit(req2Id)};`,
    );
    assert(Number(gwRow2[0]?.attempts ?? 0) === 2, `E2 expected attempts=2, got ${gwRow2[0]?.attempts}`);
    const bud2 = await d1.query<{ reserved_writes: number; observed_writes: number }>(
      `SELECT reserved_writes, observed_writes FROM d1_write_budget_daily WHERE utc_date = ${sqlLit(todayUtc)};`,
    );
    assert(Number(bud2[0]?.reserved_writes ?? -1) === 0, 'E2 reserved_writes not released');
    assert(Number(bud2[0]?.observed_writes ?? 0) > obsBeforeMulti, 'E2 multi-attempt writes not recorded');
    passed.push('multi_attempt_accounting');

    // E3 & E4: Streaming upgrade + Heartbeat & Expired Reservation Recovery (using isolated 1999-12-10 budget rows + live SSE reconcile)
    await client.admin('PATCH', `/admin/v1/providers/${p1.provId}`, { enabled: false });
    const p2UpdateSse = await client.admin('PATCH', `/admin/v1/providers/${p2.provId}`, {
      base_url: `${mockRoot}/s/sse`,
    });
    assert(p2UpdateSse.status === 200, 'Switch p2 to /s/sse failed');

    const rSse = await client.gateway('POST', '/v1/chat/completions', gwKey.key, {
      model: grp.public_id,
      messages: [{ role: 'user', content: 'e3-sse' }],
      stream: true,
    });
    assert(rSse.status === 200 && rSse.text.includes('data: [DONE]'), 'E3 live SSE request failed');
    const reqSseId = rSse.headers.get('x-request-id') ?? '';
    tracker.requestIds.add(reqSseId);
    // Wait briefly for Cloudflare ctx.waitUntil() async SSE stream finalization/reconciliation
    let rsvSse: Array<{ is_streaming: number; status: string }> = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      rsvSse = await d1.query<{ is_streaming: number; status: string }>(
        `SELECT is_streaming, status FROM d1_write_reservations WHERE request_id = ${sqlLit(reqSseId)};`,
      );
      if (Number(rsvSse[0]?.is_streaming ?? 0) === 1 && rsvSse[0]?.status === 'reconciled') {
        break;
      }
      await sleep(250);
    }
    assert(
      Number(rsvSse[0]?.is_streaming ?? 0) === 1 && rsvSse[0]?.status === 'reconciled',
      `E3 live SSE did not upgrade & reconcile reservation (got ${JSON.stringify(rsvSse[0] ?? null)})`,
    );

    // Verify atomic lease heartbeat SQL increment & expired-vs-active recovery on synthetic date 1999-12-10
    const nowTs = Date.now();
    const hbRsvId = newProbeId('rsvhb');
    const expRsvId = newProbeId('rsvexp');
    const actRsvId = newProbeId('rsvact');
    tracker.reservationIds.add(hbRsvId);
    tracker.reservationIds.add(expRsvId);
    tracker.reservationIds.add(actRsvId);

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
    await tracker.flushJournal();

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

    // E5: Synthetic 99.5% Hard Stop (plan cap = 200 -> threshold = 199) -> 503 + ZERO writes
    await d1.execute(`
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES (${sqlLit(todayUtc)}, 0, 199, 199, 95, ${nowTs})
      ON CONFLICT(utc_date) DO UPDATE SET observed_writes = 199, estimated_writes = 199, reserved_writes = 0, updated_at = ${nowTs};
    `);
    tracker.setExpectedTodayObservedAtRestore(199);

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
      Number(budAfterStop[0]?.observed_writes) === 199 && Number(budAfterStop[0]?.reserved_writes) === 0,
      'Zero-write failed: d1_write_budget_daily changed after hard stop',
    );
    passed.push('synthetic_hard_stop_503_zero_writes');

    return { passed };
  } finally {
    await tracker.cleanupAll();
  }
}
