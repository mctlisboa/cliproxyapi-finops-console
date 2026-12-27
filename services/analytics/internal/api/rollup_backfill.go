package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

type RollupBackfillStatus struct {
	Status          string `json:"status"` // pending | in_progress | complete | failed
	LastEventID     int64  `json:"last_event_id"`
	TotalRawEvents  int64  `json:"total_raw_events"`
	ProcessedEvents int64  `json:"processed_events"`
	MinRawBucketMs  *int64 `json:"min_raw_bucket_ms,omitempty"`
	StartedAtMs     *int64 `json:"started_at_ms,omitempty"`
	CompletedAtMs   *int64 `json:"completed_at_ms,omitempty"`
	LastError       string `json:"last_error,omitempty"`
}

func (s *Server) GetRollupBackfillStatus(ctx context.Context) RollupBackfillStatus {
	var st RollupBackfillStatus
	var minB, started, completed sql.NullInt64
	err := s.store.SQL.QueryRowContext(ctx, `
		SELECT status, last_event_id, total_raw_events, processed_events, min_raw_bucket, started_at, completed_at, last_error
		FROM rollup_backfill_state WHERE id = 1
	`).Scan(&st.Status, &st.LastEventID, &st.TotalRawEvents, &st.ProcessedEvents, &minB, &started, &completed, &st.LastError)
	if err == nil {
		if minB.Valid {
			v := minB.Int64
			st.MinRawBucketMs = &v
		}
		if started.Valid {
			v := started.Int64
			st.StartedAtMs = &v
		}
		if completed.Valid {
			v := completed.Int64
			st.CompletedAtMs = &v
		}
		return st
	}

	// No state row yet: detect whether legacy raw usage_events exist without rollups
	var rawCount, rollupSum int64
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM usage_events`).Scan(&rawCount)
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT COALESCE(SUM(request_count), 0) FROM usage_rollups_hourly`).Scan(&rollupSum)
	if rawCount > 0 && rollupSum == 0 {
		return RollupBackfillStatus{
			Status:         "pending",
			TotalRawEvents: rawCount,
		}
	}
	return RollupBackfillStatus{
		Status:          "complete",
		TotalRawEvents:  rawCount,
		ProcessedEvents: rawCount,
	}
}

// RunRollupBackfill performs an idempotent, resumable, retention-safe historical backfill
// from raw usage_events into usage_rollups_hourly.
//
// Safety guarantees (P0.1):
//   - Resumable: commits rollup chunks and rollup_backfill_state.last_event_id atomically.
//   - Retention-safe: never deletes usage_rollups_hourly rows older than MIN(usage_events.requested_at).
//   - Concurrent-ingest safe: acquires s.rollupMu around each chunk + boundary cutoff so newly
//     ingested events (id > targetMaxID) are never double-counted.
//   - Reconciles processed raw event count against rolled-up request_count before marking complete.
func (s *Server) RunRollupBackfill(ctx context.Context) (RollupBackfillStatus, error) {
	s.rollupMu.Lock()
	defer s.rollupMu.Unlock()

	now := time.Now().UnixMilli()
	var totalRaw, maxID int64
	var minReq sql.NullInt64
	if err := s.store.SQL.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(MAX(id), 0), MIN(requested_at) FROM usage_events`).Scan(&totalRaw, &maxID, &minReq); err != nil {
		return RollupBackfillStatus{Status: "failed", LastError: err.Error()}, err
	}

	if totalRaw == 0 || !minReq.Valid {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO rollup_backfill_state(id, status, last_event_id, total_raw_events, processed_events, min_raw_bucket, started_at, completed_at, last_error)
			VALUES(1, 'complete', 0, 0, 0, NULL, ?, ?, '')
			ON CONFLICT(id) DO UPDATE SET status='complete', completed_at=excluded.completed_at, last_error=''
		`), now, now)
		return s.GetRollupBackfillStatus(ctx), nil
	}

	minRawBucket := (minReq.Int64 / hourMs) * hourMs

	// Check if resuming a prior in_progress run
	var curStatus string
	var lastEventID, processed int64
	err := s.store.SQL.QueryRowContext(ctx, `
		SELECT status, last_event_id, processed_events FROM rollup_backfill_state WHERE id = 1
	`).Scan(&curStatus, &lastEventID, &processed)

	resuming := err == nil && curStatus == "in_progress" && lastEventID > 0 && lastEventID < maxID
	if !resuming {
		lastEventID = 0
		processed = 0
		initTx, txErr := s.store.SQL.BeginTx(ctx, nil)
		if txErr != nil {
			return RollupBackfillStatus{Status: "failed", LastError: txErr.Error()}, txErr
		}
		// Retention-safe: ONLY replace buckets >= minRawBucket; preserve all older post-retention rollups!
		if _, dErr := initTx.ExecContext(ctx, s.store.Rebind(`DELETE FROM usage_rollups_hourly WHERE bucket_start >= ?`), minRawBucket); dErr != nil {
			_ = initTx.Rollback()
			return RollupBackfillStatus{Status: "failed", LastError: dErr.Error()}, dErr
		}
		if _, sErr := initTx.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO rollup_backfill_state(id, status, last_event_id, total_raw_events, processed_events, min_raw_bucket, started_at, completed_at, last_error)
			VALUES(1, 'in_progress', 0, ?, 0, ?, ?, NULL, '')
			ON CONFLICT(id) DO UPDATE SET
				status='in_progress', last_event_id=0, total_raw_events=excluded.total_raw_events,
				processed_events=0, min_raw_bucket=excluded.min_raw_bucket,
				started_at=excluded.started_at, completed_at=NULL, last_error=''
		`), totalRaw, minRawBucket, now); sErr != nil {
			_ = initTx.Rollback()
			return RollupBackfillStatus{Status: "failed", LastError: sErr.Error()}, sErr
		}
		if cErr := initTx.Commit(); cErr != nil {
			return RollupBackfillStatus{Status: "failed", LastError: cErr.Error()}, cErr
		}
	}

	const chunkSize = 5000
	for {
		if ctx.Err() != nil {
			return s.GetRollupBackfillStatus(ctx), ctx.Err()
		}
		tx, txErr := s.store.SQL.BeginTx(ctx, nil)
		if txErr != nil {
			return s.markBackfillFailed(ctx, txErr)
		}
		rows, qErr := tx.QueryContext(ctx, s.store.Rebind(`
			SELECT id, requested_at, proxy_instance_id, provider_id, COALESCE(subscription_id,''),
			       COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''),
			       executed_model, attribution_status, COALESCE(api_equiv_currency,'USD'),
			       failed, http_status, pricing_status,
			       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
			       output_non_reason_tokens, reasoning_tokens, total_tokens,
			       COALESCE(api_equiv_micros,0), COALESCE(metered_actual_micros,0), latency_ms
			FROM usage_events
			WHERE id > ? AND id <= ?
			ORDER BY id ASC LIMIT `+strconv.Itoa(chunkSize)), lastEventID, maxID)
		if qErr != nil {
			_ = tx.Rollback()
			return s.markBackfillFailed(ctx, qErr)
		}

		rollups := map[string]*rollupDelta{}
		chunkCount := int64(0)
		chunkLastID := lastEventID
		for rows.Next() {
			var (
				id, reqAt, inU, cR, cW, outNR, reas, totTok, apiM, metM, latMs int64
				inst, prov, sub, hID, pID, aID, mod, attr, cur, prSt           string
				failedInt, httpSt                                              int
			)
			if scanErr := rows.Scan(&id, &reqAt, &inst, &prov, &sub, &hID, &pID, &aID, &mod, &attr, &cur,
				&failedInt, &httpSt, &prSt, &inU, &cR, &cW, &outNR, &reas, &totTok, &apiM, &metM, &latMs); scanErr != nil {
				continue
			}
			chunkLastID = id
			chunkCount++
			bucket := (reqAt / hourMs) * hourMs
			rKey := fmt.Sprintf("%d|%s|%s|%s|%s|%s|%s|%s|%s|%s", bucket, inst, prov, sub, hID, pID, aID, mod, attr, cur)
			rd, ok := rollups[rKey]
			if !ok {
				rd = &rollupDelta{
					bucketStart: bucket, proxyInstanceID: inst, providerID: prov, subscriptionID: sub,
					harnessID: hID, projectID: pID, agentID: aID, executedModel: mod,
					attributionStatus: attr, currency: cur, latencyHist: map[int64]int64{},
				}
				rollups[rKey] = rd
			}
			rd.requests++
			if failedInt != 0 {
				rd.failed++
			} else {
				rd.successes++
			}
			if httpSt == 429 {
				rd.rateLimited++
			}
			if prSt == "priced" || prSt == "failed_zero" {
				rd.priced++
			} else {
				rd.unpriced++
			}
			rd.inputUncached += inU
			rd.cacheRead += cR
			rd.cacheWrite += cW
			rd.outputNonReason += outNR
			rd.reasoning += reas
			rd.totalTokens += totTok
			rd.apiEquivMicros += apiM
			rd.meteredActualMicros += metM
			rd.latencySumMs += latMs
			rd.latencyHist[engine.LatencyBucketKey(latMs)]++
		}
		_ = rows.Close()

		for _, rd := range rollups {
			if uErr := s.upsertRollupDelta(ctx, tx, rd); uErr != nil {
				_ = tx.Rollback()
				return s.markBackfillFailed(ctx, uErr)
			}
		}

		lastEventID = chunkLastID
		processed += chunkCount
		if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE rollup_backfill_state SET last_event_id = ?, processed_events = ? WHERE id = 1
		`), lastEventID, processed); uErr != nil {
			_ = tx.Rollback()
			return s.markBackfillFailed(ctx, uErr)
		}
		if cErr := tx.Commit(); cErr != nil {
			return s.markBackfillFailed(ctx, cErr)
		}
		if chunkCount < chunkSize || lastEventID >= maxID {
			break
		}
	}

	// Reconcile raw events <= maxID against rolled-up counts in [minRawBucket, +inf)
	var rollupSum int64
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT COALESCE(SUM(request_count), 0) FROM usage_rollups_hourly WHERE bucket_start >= ?
	`), minRawBucket).Scan(&rollupSum)
	if rollupSum < totalRaw {
		err := fmt.Errorf("rollup backfill reconciliation mismatch: rollups=%d raw=%d", rollupSum, totalRaw)
		return s.markBackfillFailed(ctx, err)
	}

	doneAt := time.Now().UnixMilli()
	_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		UPDATE rollup_backfill_state
		SET status = 'complete', processed_events = ?, completed_at = ?, last_error = ''
		WHERE id = 1
	`), processed, doneAt)
	return s.GetRollupBackfillStatus(ctx), nil
}

func (s *Server) markBackfillFailed(ctx context.Context, err error) (RollupBackfillStatus, error) {
	_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		UPDATE rollup_backfill_state SET status = 'failed', last_error = ? WHERE id = 1
	`), err.Error())
	return s.GetRollupBackfillStatus(ctx), err
}

// rebuildRollupsFromBucket rebuilds usage_rollups_hourly ONLY for buckets >= fromBucketMs
// (and never older than the oldest remaining raw event), guaranteeing post-retention
// aggregated historical rollups are NEVER deleted during repricing or account backfills.
func (s *Server) rebuildRollupsFromBucket(ctx context.Context, fromBucketMs int64) error {
	s.rollupMu.Lock()
	defer s.rollupMu.Unlock()
	return s.rebuildRollupsFromBucketLocked(ctx, fromBucketMs)
}

// rebuildAndVerifyRollupsFromBucket rebuilds affected hourly rollups and performs
// fail-closed, dimension-aware verification under s.rollupMu so concurrent ingestion
// cannot race between reconstruction and reconciliation (RC03).
func (s *Server) rebuildAndVerifyRollupsFromBucket(ctx context.Context, fromBucketMs int64) error {
	s.rollupMu.Lock()
	defer s.rollupMu.Unlock()
	if err := s.rebuildRollupsFromBucketLocked(ctx, fromBucketMs); err != nil {
		return err
	}
	return s.verifyRollupsFromBucketLocked(ctx, fromBucketMs)
}

// VerifyRollupsFromBucket reconciles raw usage_events against usage_rollups_hourly from
// fromBucketMs onward across every hourly bucket, currency, and attribution dimension,
// verifying request counts, token counts, and expenditure. Propagates all SQL/scan errors (RC03).
func (s *Server) VerifyRollupsFromBucket(ctx context.Context, fromBucketMs int64) error {
	s.rollupMu.Lock()
	defer s.rollupMu.Unlock()
	return s.verifyRollupsFromBucketLocked(ctx, fromBucketMs)
}

func (s *Server) rebuildRollupsFromBucketLocked(ctx context.Context, fromBucketMs int64) error {
	var minReq sql.NullInt64
	if err := s.store.SQL.QueryRowContext(ctx, `SELECT MIN(requested_at) FROM usage_events`).Scan(&minReq); err != nil {
		return err
	}
	if !minReq.Valid {
		// No raw events remain; preserve all historical rollups untouched!
		return nil
	}
	minRawBucket := (minReq.Int64 / hourMs) * hourMs
	effectiveFrom := (fromBucketMs / hourMs) * hourMs
	if effectiveFrom < minRawBucket {
		effectiveFrom = minRawBucket
	}

	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, s.store.Rebind(`DELETE FROM usage_rollups_hourly WHERE bucket_start >= ?`), effectiveFrom); err != nil {
		return err
	}

	const chunkSize = 2000
	var lastID int64
	for {
		rows, qErr := tx.QueryContext(ctx, s.store.Rebind(`
			SELECT id, requested_at, proxy_instance_id, provider_id, COALESCE(subscription_id,''),
			       COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''),
			       executed_model, attribution_status, COALESCE(api_equiv_currency,'USD'),
			       failed, http_status, pricing_status,
			       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
			       output_non_reason_tokens, reasoning_tokens, total_tokens,
			       COALESCE(api_equiv_micros,0), COALESCE(metered_actual_micros,0), latency_ms
			FROM usage_events
			WHERE id > ? AND requested_at >= ?
			ORDER BY id ASC LIMIT `+strconv.Itoa(chunkSize)), lastID, effectiveFrom)
		if qErr != nil {
			return qErr
		}
		rollups := map[string]*rollupDelta{}
		count := 0
		for rows.Next() {
			var (
				id, reqAt, inU, cR, cW, outNR, reas, totTok, apiM, metM, latMs int64
				inst, prov, sub, hID, pID, aID, mod, attr, cur, prSt           string
				failedInt, httpSt                                              int
			)
			if scanErr := rows.Scan(&id, &reqAt, &inst, &prov, &sub, &hID, &pID, &aID, &mod, &attr, &cur,
				&failedInt, &httpSt, &prSt, &inU, &cR, &cW, &outNR, &reas, &totTok, &apiM, &metM, &latMs); scanErr != nil {
				_ = rows.Close()
				return fmt.Errorf("scan usage_events during rollup rebuild: %w", scanErr)
			}
			lastID = id
			count++
			bucket := (reqAt / hourMs) * hourMs
			rKey := fmt.Sprintf("%d|%s|%s|%s|%s|%s|%s|%s|%s|%s", bucket, inst, prov, sub, hID, pID, aID, mod, attr, cur)
			rd, ok := rollups[rKey]
			if !ok {
				rd = &rollupDelta{
					bucketStart: bucket, proxyInstanceID: inst, providerID: prov, subscriptionID: sub,
					harnessID: hID, projectID: pID, agentID: aID, executedModel: mod,
					attributionStatus: attr, currency: cur, latencyHist: map[int64]int64{},
				}
				rollups[rKey] = rd
			}
			rd.requests++
			if failedInt != 0 {
				rd.failed++
			} else {
				rd.successes++
			}
			if httpSt == 429 {
				rd.rateLimited++
			}
			if prSt == "priced" || prSt == "failed_zero" {
				rd.priced++
			} else {
				rd.unpriced++
			}
			rd.inputUncached += inU
			rd.cacheRead += cR
			rd.cacheWrite += cW
			rd.outputNonReason += outNR
			rd.reasoning += reas
			rd.totalTokens += totTok
			rd.apiEquivMicros += apiM
			rd.meteredActualMicros += metM
			rd.latencySumMs += latMs
			rd.latencyHist[engine.LatencyBucketKey(latMs)]++
		}
		if rErr := rows.Err(); rErr != nil {
			_ = rows.Close()
			return fmt.Errorf("iterate usage_events during rollup rebuild: %w", rErr)
		}
		_ = rows.Close()
		for _, rd := range rollups {
			if uErr := s.upsertRollupDelta(ctx, tx, rd); uErr != nil {
				return uErr
			}
		}
		if count < chunkSize {
			break
		}
	}
	return tx.Commit()
}

type rollupVerifyKey struct {
	bucketStart       int64
	proxyInstanceID   string
	providerID        string
	subscriptionID    string
	harnessID         string
	projectID         string
	agentID           string
	executedModel     string
	attributionStatus string
	currency          string
}

type rollupVerifyMetrics struct {
	requests            int64
	totalTokens         int64
	apiEquivMicros      int64
	meteredActualMicros int64
}

func (s *Server) verifyRollupsFromBucketLocked(ctx context.Context, fromBucketMs int64) error {
	var minReq sql.NullInt64
	if err := s.store.SQL.QueryRowContext(ctx, `SELECT MIN(requested_at) FROM usage_events`).Scan(&minReq); err != nil {
		return fmt.Errorf("verify rollups min raw requested_at: %w", err)
	}
	if !minReq.Valid {
		return nil
	}
	minRawBucket := (minReq.Int64 / hourMs) * hourMs
	effFrom := (fromBucketMs / hourMs) * hourMs
	if effFrom < minRawBucket {
		effFrom = minRawBucket
	}

	rawRows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT
			(requested_at / 3600000) * 3600000 AS bucket_start,
			proxy_instance_id,
			provider_id,
			COALESCE(subscription_id, ''),
			COALESCE(harness_id, ''),
			COALESCE(project_id, ''),
			COALESCE(agent_id, ''),
			executed_model,
			attribution_status,
			COALESCE(api_equiv_currency, 'USD'),
			COUNT(*),
			COALESCE(SUM(total_tokens), 0),
			COALESCE(SUM(COALESCE(api_equiv_micros, 0)), 0),
			COALESCE(SUM(COALESCE(metered_actual_micros, 0)), 0)
		FROM usage_events
		WHERE requested_at >= ?
		GROUP BY
			(requested_at / 3600000) * 3600000,
			proxy_instance_id, provider_id, COALESCE(subscription_id, ''),
			COALESCE(harness_id, ''), COALESCE(project_id, ''), COALESCE(agent_id, ''),
			executed_model, attribution_status, COALESCE(api_equiv_currency, 'USD')
	`), effFrom)
	if err != nil {
		return fmt.Errorf("verify rollups query raw aggregates: %w", err)
	}
	defer rawRows.Close()

	rawMap := map[rollupVerifyKey]rollupVerifyMetrics{}
	for rawRows.Next() {
		var k rollupVerifyKey
		var m rollupVerifyMetrics
		if err := rawRows.Scan(
			&k.bucketStart, &k.proxyInstanceID, &k.providerID, &k.subscriptionID,
			&k.harnessID, &k.projectID, &k.agentID, &k.executedModel, &k.attributionStatus, &k.currency,
			&m.requests, &m.totalTokens, &m.apiEquivMicros, &m.meteredActualMicros,
		); err != nil {
			return fmt.Errorf("verify rollups scan raw aggregate: %w", err)
		}
		rawMap[k] = m
	}
	if err := rawRows.Err(); err != nil {
		return fmt.Errorf("verify rollups iterate raw aggregates: %w", err)
	}

	rollupRows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT
			bucket_start,
			proxy_instance_id,
			provider_id,
			subscription_id,
			harness_id,
			project_id,
			agent_id,
			executed_model,
			attribution_status,
			currency,
			request_count,
			total_tokens,
			api_equiv_micros,
			metered_actual_micros
		FROM usage_rollups_hourly
		WHERE bucket_start >= ?
	`), effFrom)
	if err != nil {
		return fmt.Errorf("verify rollups query hourly rollups: %w", err)
	}
	defer rollupRows.Close()

	rollupMap := map[rollupVerifyKey]rollupVerifyMetrics{}
	for rollupRows.Next() {
		var k rollupVerifyKey
		var m rollupVerifyMetrics
		if err := rollupRows.Scan(
			&k.bucketStart, &k.proxyInstanceID, &k.providerID, &k.subscriptionID,
			&k.harnessID, &k.projectID, &k.agentID, &k.executedModel, &k.attributionStatus, &k.currency,
			&m.requests, &m.totalTokens, &m.apiEquivMicros, &m.meteredActualMicros,
		); err != nil {
			return fmt.Errorf("verify rollups scan hourly rollup: %w", err)
		}
		rollupMap[k] = m
	}
	if err := rollupRows.Err(); err != nil {
		return fmt.Errorf("verify rollups iterate hourly rollups: %w", err)
	}

	for k, rm := range rawMap {
		lm, ok := rollupMap[k]
		if !ok {
			return fmt.Errorf("rollup verification missing bucket=%d cur=%s sub=%s harness=%s model=%s (raw req=%d tok=%d api=%d)",
				k.bucketStart, k.currency, k.subscriptionID, k.harnessID, k.executedModel, rm.requests, rm.totalTokens, rm.apiEquivMicros)
		}
		if rm != lm {
			return fmt.Errorf("rollup verification mismatch bucket=%d cur=%s sub=%s harness=%s model=%s: raw(req=%d tok=%d api=%d met=%d) != rollup(req=%d tok=%d api=%d met=%d)",
				k.bucketStart, k.currency, k.subscriptionID, k.harnessID, k.executedModel,
				rm.requests, rm.totalTokens, rm.apiEquivMicros, rm.meteredActualMicros,
				lm.requests, lm.totalTokens, lm.apiEquivMicros, lm.meteredActualMicros)
		}
	}
	for k, lm := range rollupMap {
		if _, ok := rawMap[k]; !ok {
			return fmt.Errorf("rollup verification unexpected extra row bucket=%d cur=%s sub=%s harness=%s model=%s (rollup req=%d tok=%d api=%d)",
				k.bucketStart, k.currency, k.subscriptionID, k.harnessID, k.executedModel, lm.requests, lm.totalTokens, lm.apiEquivMicros)
		}
	}
	return nil
}

// ensureRollupBackfillOnStartup automatically migrates any pre-0002 raw usage_events
// so upgrading an existing SQLite/Postgres deployment never loses historical visibility.
func (s *Server) ensureRollupBackfillOnStartup() {
	ctx := context.Background()
	st := s.GetRollupBackfillStatus(ctx)
	if st.Status == "pending" || st.Status == "in_progress" {
		_, _ = s.RunRollupBackfill(ctx)
	}
}

// Unused helper guard if json is needed later
var _ = json.Marshal
