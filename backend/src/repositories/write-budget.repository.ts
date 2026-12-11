export type ReservationStatus = 'active' | 'reconciled' | 'recovered';

export interface WriteBudgetDailyRow {
  utc_date: string;
  reserved_writes: number;
  observed_writes: number;
  estimated_writes: number;
  highest_stage_alert: number;
  updated_at: number;
}

export interface WriteReservationRow {
  id: string;
  request_id: string;
  utc_date: string;
  status: ReservationStatus;
  reserved_writes: number;
  heartbeats_writes: number;
  stage_alert_claimed: number;
  is_streaming: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

export interface ReserveBudgetResult {
  accepted: boolean;
  daily: WriteBudgetDailyRow | null;
  claimedStageAlert: 0 | 75 | 85 | 95;
  metaRowsWritten: number;
}

export class WriteBudgetRepository {
  constructor(private readonly db: D1Database) {}

  async getDailyStatus(utcDate: string): Promise<WriteBudgetDailyRow | null> {
    const row = await this.db
      .prepare('SELECT * FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(utcDate)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      utc_date: String(row.utc_date),
      reserved_writes: Number(row.reserved_writes ?? 0),
      observed_writes: Number(row.observed_writes ?? 0),
      estimated_writes: Number(row.estimated_writes ?? 0),
      highest_stage_alert: Number(row.highest_stage_alert ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  async getReservationById(id: string): Promise<WriteReservationRow | null> {
    const row = await this.db
      .prepare('SELECT * FROM d1_write_reservations WHERE id = ?')
      .bind(id)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return this.mapReservationRow(row);
  }

  async listExpiredActiveReservations(now: number, limit = 10): Promise<WriteReservationRow[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM d1_write_reservations
         WHERE status = 'active' AND expires_at <= ?
         ORDER BY expires_at ASC
         LIMIT ?`,
      )
      .bind(now, limit)
      .all<Record<string, unknown>>();
    return res.results.map((r) => this.mapReservationRow(r));
  }

  async reserveAtomic(input: {
    reservationId: string;
    requestId: string;
    utcDate: string;
    reserveAmount: number;
    isStreaming: boolean;
    expiresAt: number;
    dailyLimit: number;
    hardStopCap: number;
    seedBaselineWrites: number;
    now: number;
  }): Promise<ReserveBudgetResult> {
    const seedStmt = this.db
      .prepare(
        `INSERT INTO d1_write_budget_daily (
          utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at
        ) VALUES (?, 0, ?, ?, 0, ?)
        ON CONFLICT(utc_date) DO NOTHING`,
      )
      .bind(input.utcDate, input.seedBaselineWrites, input.seedBaselineWrites, input.now);

    const insertResStmt = this.db
      .prepare(
        `INSERT INTO d1_write_reservations (
          id, request_id, utc_date, status, reserved_writes, heartbeats_writes,
          stage_alert_claimed, is_streaming, expires_at, created_at, updated_at
        )
        SELECT
          ?, ?, ?, 'active', ?, 0,
          CASE
            WHEN ? > 0 AND ((MAX(b.observed_writes, b.estimated_writes) + b.reserved_writes + ?) * 100.0 / ?) >= 95
                 AND b.highest_stage_alert < 95 THEN 95
            WHEN ? > 0 AND ((MAX(b.observed_writes, b.estimated_writes) + b.reserved_writes + ?) * 100.0 / ?) >= 85
                 AND b.highest_stage_alert < 85 THEN 85
            WHEN ? > 0 AND ((MAX(b.observed_writes, b.estimated_writes) + b.reserved_writes + ?) * 100.0 / ?) >= 75
                 AND b.highest_stage_alert < 75 THEN 75
            ELSE 0
          END,
          ?, ?, ?, ?
        FROM d1_write_budget_daily b
        WHERE b.utc_date = ?
          AND (MAX(b.observed_writes, b.estimated_writes) + b.reserved_writes + ?) <= ?`,
      )
      .bind(
        input.reservationId,
        input.requestId,
        input.utcDate,
        input.reserveAmount,
        input.dailyLimit,
        input.reserveAmount,
        input.dailyLimit,
        input.dailyLimit,
        input.reserveAmount,
        input.dailyLimit,
        input.dailyLimit,
        input.reserveAmount,
        input.dailyLimit,
        input.isStreaming ? 1 : 0,
        input.expiresAt,
        input.now,
        input.now,
        input.utcDate,
        input.reserveAmount,
        input.hardStopCap,
      );

    const updateDailyStmt = this.db
      .prepare(
        `UPDATE d1_write_budget_daily
         SET
           reserved_writes = reserved_writes + ?,
           highest_stage_alert = MAX(
             highest_stage_alert,
             COALESCE((SELECT stage_alert_claimed FROM d1_write_reservations WHERE id = ?), 0)
           ),
           updated_at = ?
         WHERE utc_date = ?
           AND EXISTS (SELECT 1 FROM d1_write_reservations WHERE id = ? AND status = 'active')
         RETURNING
           utc_date,
           reserved_writes,
           observed_writes,
           estimated_writes,
           highest_stage_alert,
           updated_at,
           (SELECT stage_alert_claimed FROM d1_write_reservations WHERE id = ?) AS claimed_stage_alert`,
      )
      .bind(
        input.reserveAmount,
        input.reservationId,
        input.now,
        input.utcDate,
        input.reservationId,
        input.reservationId,
      );

    const results = await this.db.batch<Record<string, unknown>>([
      seedStmt,
      insertResStmt,
      updateDailyStmt,
    ]);

    const seedRes = results[0];
    const insertRes = results[1];
    const updateRes = results[2];

    const metaRowsWritten =
      Number(seedRes?.meta?.rows_written ?? 0) +
      Number(insertRes?.meta?.rows_written ?? 0) +
      Number(updateRes?.meta?.rows_written ?? 0);

    const returned = updateRes?.results?.[0];
    if (!returned) {
      const latest = await this.getDailyStatus(input.utcDate);
      return {
        accepted: false,
        daily: latest,
        claimedStageAlert: 0,
        metaRowsWritten,
      };
    }

    const claimedRaw = Number(returned.claimed_stage_alert ?? 0);
    const claimedStageAlert: 0 | 75 | 85 | 95 =
      claimedRaw === 95 ? 95 : claimedRaw === 85 ? 85 : claimedRaw === 75 ? 75 : 0;

    return {
      accepted: true,
      daily: {
        utc_date: String(returned.utc_date),
        reserved_writes: Number(returned.reserved_writes ?? 0),
        observed_writes: Number(returned.observed_writes ?? 0),
        estimated_writes: Number(returned.estimated_writes ?? 0),
        highest_stage_alert: Number(returned.highest_stage_alert ?? 0),
        updated_at: Number(returned.updated_at ?? 0),
      },
      claimedStageAlert,
      metaRowsWritten,
    };
  }

  async upgradeReservationToStreaming(input: {
    reservationId: string;
    utcDate: string;
    prevReservedWrites: number;
    additionalReserve: number;
    nextExpiresAt: number;
    hardStopCap: number;
    now: number;
  }): Promise<boolean> {
    if (input.additionalReserve <= 0) return true;
    const upgradedResTotal = input.prevReservedWrites + input.additionalReserve;

    // 3-statement atomic db.batch():
    // Stmt 1 stages additionalReserve on d1_write_reservations (only if active, is_streaming=0 & headroom fits),
    // Stmt 2 increments d1_write_budget_daily.reserved_writes iff Stmt 1 staged upgradedResTotal,
    // Stmt 3 marks is_streaming=1 atomically so a concurrent caller cannot apply Stmt 2 twice.
    const stmt1 = this.db
      .prepare(
        `UPDATE d1_write_reservations
         SET
           reserved_writes = ?,
           expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END,
           updated_at = ?
         WHERE id = ?
           AND status = 'active'
           AND is_streaming = 0
           AND reserved_writes = ?
           AND EXISTS (
             SELECT 1 FROM d1_write_budget_daily b
             WHERE b.utc_date = ?
               AND (MAX(b.observed_writes, b.estimated_writes) + b.reserved_writes + ?) <= ?
           )`,
      )
      .bind(
        upgradedResTotal,
        input.nextExpiresAt,
        input.nextExpiresAt,
        input.now,
        input.reservationId,
        input.prevReservedWrites,
        input.utcDate,
        input.additionalReserve,
        input.hardStopCap,
      );

    const stmt2 = this.db
      .prepare(
        `UPDATE d1_write_budget_daily
         SET
           reserved_writes = reserved_writes + ?,
           updated_at = ?
         WHERE utc_date = ?
           AND EXISTS (
             SELECT 1 FROM d1_write_reservations
             WHERE id = ? AND status = 'active' AND is_streaming = 0 AND reserved_writes = ?
           )`,
      )
      .bind(
        input.additionalReserve,
        input.now,
        input.utcDate,
        input.reservationId,
        upgradedResTotal,
      );

    const stmt3 = this.db
      .prepare(
        `UPDATE d1_write_reservations
         SET is_streaming = 1
         WHERE id = ? AND status = 'active' AND is_streaming = 0 AND reserved_writes = ?
         RETURNING reserved_writes`,
      )
      .bind(input.reservationId, upgradedResTotal);

    const results = await this.db.batch<{ reserved_writes: number }>([stmt1, stmt2, stmt3]);
    return Boolean(results[2]?.results?.[0]);
  }

  async heartbeatReservation(input: {
    reservationId: string;
    nextExpiresAt: number;
    heartbeatPhysicalCost: number;
    now: number;
  }): Promise<{ active: boolean; heartbeatsWrites: number }> {
    const row = await this.db
      .prepare(
        `UPDATE d1_write_reservations
         SET
           is_streaming = 1,
           expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END,
           heartbeats_writes = heartbeats_writes + ?,
           updated_at = ?
         WHERE id = ? AND status = 'active'
         RETURNING heartbeats_writes`,
      )
      .bind(
        input.nextExpiresAt,
        input.nextExpiresAt,
        input.heartbeatPhysicalCost,
        input.now,
        input.reservationId,
      )
      .first<{ heartbeats_writes: number }>();

    if (!row) {
      return { active: false, heartbeatsWrites: 0 };
    }
    return { active: true, heartbeatsWrites: Number(row.heartbeats_writes ?? 0) };
  }

  async reconcileReservation(input: {
    reservationId: string;
    utcDate: string;
    reservedAmount: number;
    observedDelta: number;
    estimatedDelta: number;
    now: number;
  }): Promise<boolean> {
    // Runs inside one atomic db.batch transaction:
    // Stmt 1 reads status='active' BEFORE Stmt 2 closes it, guaranteeing exact-once settlement.
    const updateDaily = this.db
      .prepare(
        `UPDATE d1_write_budget_daily
         SET
           reserved_writes = CASE
             WHEN EXISTS (SELECT 1 FROM d1_write_reservations WHERE id = ? AND status = 'active')
             THEN MAX(0, reserved_writes - ?)
             ELSE reserved_writes
           END,
           observed_writes = observed_writes + CASE
             WHEN EXISTS (SELECT 1 FROM d1_write_reservations WHERE id = ? AND status = 'active')
             THEN ? ELSE 0 END,
           estimated_writes = estimated_writes + CASE
             WHEN EXISTS (SELECT 1 FROM d1_write_reservations WHERE id = ? AND status = 'active')
             THEN ? ELSE 0 END,
           updated_at = ?
         WHERE utc_date = ?`,
      )
      .bind(
        input.reservationId,
        input.reservedAmount,
        input.reservationId,
        Math.max(0, input.observedDelta),
        input.reservationId,
        Math.max(0, input.estimatedDelta),
        input.now,
        input.utcDate,
      );

    const closeRes = this.db
      .prepare(
        `UPDATE d1_write_reservations
         SET status = 'reconciled', closed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .bind(input.now, input.now, input.reservationId);

    const results = await this.db.batch([updateDaily, closeRes]);
    return Number(results[1]?.meta?.changes ?? 0) > 0;
  }

  async recoverSingleReservation(input: {
    reservationId: string;
    utcDate: string;
    reservedAmount: number;
    settledPhysicalWrites: number;
    cutoffNow: number;
    now: number;
  }): Promise<boolean> {
    // Both statements enforce status='active' AND expires_at <= cutoffNow atomically so a concurrent
    // heartbeat extending expires_at past cutoffNow prevents stale recovery from releasing an active lease.
    const updateDaily = this.db
      .prepare(
        `UPDATE d1_write_budget_daily
         SET
           reserved_writes = CASE
             WHEN EXISTS (
               SELECT 1 FROM d1_write_reservations
               WHERE id = ? AND status = 'active' AND expires_at <= ?
             )
             THEN MAX(0, reserved_writes - ?)
             ELSE reserved_writes
           END,
           observed_writes = observed_writes + CASE
             WHEN EXISTS (
               SELECT 1 FROM d1_write_reservations
               WHERE id = ? AND status = 'active' AND expires_at <= ?
             )
             THEN ? ELSE 0 END,
           estimated_writes = estimated_writes + CASE
             WHEN EXISTS (
               SELECT 1 FROM d1_write_reservations
               WHERE id = ? AND status = 'active' AND expires_at <= ?
             )
             THEN ? ELSE 0 END,
           updated_at = ?
         WHERE utc_date = ?`,
      )
      .bind(
        input.reservationId,
        input.cutoffNow,
        input.reservedAmount,
        input.reservationId,
        input.cutoffNow,
        Math.max(0, input.settledPhysicalWrites),
        input.reservationId,
        input.cutoffNow,
        Math.max(0, input.settledPhysicalWrites),
        input.now,
        input.utcDate,
      );

    const markRecovered = this.db
      .prepare(
        `UPDATE d1_write_reservations
         SET status = 'recovered', closed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND expires_at <= ?`,
      )
      .bind(input.now, input.now, input.reservationId, input.cutoffNow);

    const results = await this.db.batch([updateDaily, markRecovered]);
    return Number(results[1]?.meta?.changes ?? 0) > 0;
  }

  async getCommittedEvidenceForRequest(requestId: string): Promise<{
    usageEventsCount: number;
    hasGatewayRequest: boolean;
  }> {
    const row = await this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM usage_events WHERE request_id = ?) AS ue_cnt,
           EXISTS(SELECT 1 FROM gateway_requests WHERE id = ?) AS has_gw`,
      )
      .bind(requestId, requestId)
      .first<{ ue_cnt: number; has_gw: number }>();

    return {
      usageEventsCount: Number(row?.ue_cnt ?? 0),
      hasGatewayRequest: Number(row?.has_gw ?? 0) > 0,
    };
  }

  async incrementDirectWrites(input: {
    utcDate: string;
    observedDelta: number;
    estimatedDelta: number;
    now: number;
  }): Promise<void> {
    const obs = Math.max(0, Math.round(input.observedDelta));
    const est = Math.max(0, Math.round(input.estimatedDelta));
    await this.db
      .prepare(
        `INSERT INTO d1_write_budget_daily (
          utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at
        ) VALUES (?, 0, ?, ?, 0, ?)
        ON CONFLICT(utc_date) DO UPDATE SET
          observed_writes = observed_writes + excluded.observed_writes,
          estimated_writes = estimated_writes + excluded.estimated_writes,
          updated_at = excluded.updated_at`,
      )
      .bind(input.utcDate, obs, est, input.now)
      .run();
  }

  async deleteOldClosedReservations(cutoffMs: number, batchSize = 500): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM d1_write_reservations
         WHERE id IN (
           SELECT id FROM d1_write_reservations
           WHERE status IN ('reconciled', 'recovered') AND updated_at < ?
           LIMIT ?
         )`,
      )
      .bind(cutoffMs, batchSize)
      .run();
    return Number(res.meta.changes ?? 0);
  }

  private mapReservationRow(row: Record<string, unknown>): WriteReservationRow {
    return {
      id: String(row.id),
      request_id: String(row.request_id),
      utc_date: String(row.utc_date),
      status: String(row.status) as ReservationStatus,
      reserved_writes: Number(row.reserved_writes ?? 0),
      heartbeats_writes: Number(row.heartbeats_writes ?? 0),
      stage_alert_claimed: Number(row.stage_alert_claimed ?? 0),
      is_streaming: Number(row.is_streaming ?? 0),
      expires_at: Number(row.expires_at ?? 0),
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
      closed_at: row.closed_at !== null && row.closed_at !== undefined ? Number(row.closed_at) : null,
    };
  }
}
