package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"

	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

type QuotaBackfillStatus struct {
	Status            string `json:"status"`
	LastEventID       int64  `json:"last_event_id"`
	ScannedEvents     int64  `json:"scanned_events"`
	InsertedSnapshots int64  `json:"inserted_snapshots"`
	StartedAtMs       *int64 `json:"started_at_ms,omitempty"`
	CompletedAtMs     *int64 `json:"completed_at_ms,omitempty"`
	LastError         string `json:"last_error,omitempty"`
}

func (s *Server) ensureQuotaBackfillOnStartup() {
	ctx := context.Background()
	st := s.GetQuotaBackfillStatus(ctx)
	if st.Status == "complete" {
		return
	}
	if _, err := s.RunQuotaBackfill(ctx, false); err != nil {
		log.Printf("quota header backfill startup error (resumable): %v", err)
	}
}

func (s *Server) GetQuotaBackfillStatus(ctx context.Context) QuotaBackfillStatus {
	st := QuotaBackfillStatus{Status: "pending"}
	var started, completed sql.NullInt64
	err := s.store.SQL.QueryRowContext(ctx, `
		SELECT status, last_event_id, scanned_events, inserted_snapshots, started_at, completed_at, COALESCE(last_error,'')
		FROM quota_backfill_state WHERE id = 1
	`).Scan(&st.Status, &st.LastEventID, &st.ScannedEvents, &st.InsertedSnapshots, &started, &completed, &st.LastError)
	if err != nil {
		return st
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

// insertParsedHeaderQuotas persists all parsed header quotas inside tx,
// using idempotent deduplication when sourceEventID is provided and surfacing
// any SQL write error to the caller.
func (s *Server) insertParsedHeaderQuotas(
	ctx context.Context,
	tx *sql.Tx,
	acctID, subID string,
	observedAtMs int64,
	sourceEventID *int64,
	safeHeaders map[string]string,
	httpStatus int,
) (int64, error) {
	if acctID == "" || len(safeHeaders) == 0 {
		return 0, nil
	}
	parsed := engine.ParseQuotaHeaders(safeHeaders, httpStatus)
	if len(parsed) == 0 {
		return 0, nil
	}

	var subNull sql.NullString
	if subID != "" {
		subNull = sql.NullString{String: subID, Valid: true}
	}
	var evNull sql.NullInt64
	if sourceEventID != nil && *sourceEventID > 0 {
		evNull = sql.NullInt64{Int64: *sourceEventID, Valid: true}
	}

	insertSQL := `
		INSERT INTO quota_snapshots(
			upstream_account_id, subscription_id, observed_at, window_kind, model_scope,
			provenance, utilization_pct, remaining_units, limit_units, unit_label,
			resets_at, rate_limited, source_event_id, window_status, window_seconds
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`
	if evNull.Valid {
		// Idempotent insert + attribution reconciliation on conflict:
		// Never duplicates rows on rerun, and updates subscription_id cleanly if
		// an account was retrospectively assigned to a subscription (P1.5).
		insertSQL += `
		ON CONFLICT (source_event_id, upstream_account_id, window_kind, unit_label, model_scope)
		WHERE source_event_id IS NOT NULL
		DO UPDATE SET subscription_id = excluded.subscription_id
		WHERE COALESCE(quota_snapshots.subscription_id, '') != COALESCE(excluded.subscription_id, '')
		`
	}
	insertSQL = s.store.Rebind(insertSQL)

	var inserted int64
	for _, q := range parsed {
		rl := 0
		if q.RateLimited {
			rl = 1
		}
		var statusNull sql.NullString
		if q.WindowStatus != "" {
			statusNull = sql.NullString{String: q.WindowStatus, Valid: true}
		}
		res, err := tx.ExecContext(ctx, insertSQL,
			acctID, subNull, observedAtMs, q.WindowKind, q.ModelScope,
			q.Provenance, q.UtilizationPct, q.RemainingUnits, q.LimitUnits, q.UnitLabel,
			q.ResetsAtMs, rl, evNull, statusNull, q.WindowSeconds,
		)
		if err != nil {
			return inserted, fmt.Errorf("insert quota snapshot (%s/%s): %w", q.WindowKind, q.ModelScope, err)
		}
		if n, _ := res.RowsAffected(); n > 0 {
			inserted += n
		}
	}
	return inserted, nil
}

// RunQuotaBackfill scans usage_events.safe_headers_json in idempotent batches,
// resolves each account's effective subscription at observation time, and
// populates quota_snapshots without overwriting newer readings, duplicating
// rows on reruns, or re-ingesting usage.
func (s *Server) RunQuotaBackfill(ctx context.Context, fullRescan bool) (QuotaBackfillStatus, error) {
	now := s.nowMs()

	var startAfterID int64
	var scannedTotal int64
	var insertedTotal int64

	if !fullRescan {
		cur := s.GetQuotaBackfillStatus(ctx)
		if cur.Status == "complete" {
			return cur, nil
		}
		startAfterID = cur.LastEventID
		scannedTotal = cur.ScannedEvents
		insertedTotal = cur.InsertedSnapshots
	}

	upsertState := s.store.Rebind(`
		INSERT INTO quota_backfill_state(id, status, last_event_id, scanned_events, inserted_snapshots, started_at, completed_at, last_error)
		VALUES(1, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			status = excluded.status,
			last_event_id = excluded.last_event_id,
			scanned_events = excluded.scanned_events,
			inserted_snapshots = excluded.inserted_snapshots,
			started_at = COALESCE(quota_backfill_state.started_at, excluded.started_at),
			completed_at = excluded.completed_at,
			last_error = excluded.last_error
	`)
	if _, err := s.store.SQL.ExecContext(ctx, upsertState, "in_progress", startAfterID, scannedTotal, insertedTotal, now, nil, ""); err != nil {
		return QuotaBackfillStatus{Status: "failed", LastError: err.Error()}, err
	}

	const batchSize = 500
	lastID := startAfterID

	for {
		type evRow struct {
			id          int64
			acctID      string
			evSubID     string
			requestedAt int64
			httpStatus  int
			headersJSON string
		}

		rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
			SELECT id, COALESCE(upstream_account_id,''), COALESCE(subscription_id,''), requested_at, COALESCE(http_status, 200), COALESCE(safe_headers_json,'')
			FROM usage_events
			WHERE id > ?
			  AND upstream_account_id IS NOT NULL
			  AND upstream_account_id != ''
			  AND safe_headers_json IS NOT NULL
			  AND safe_headers_json != ''
			  AND safe_headers_json != '{}'
			ORDER BY id ASC
			LIMIT ?
		`), lastID, batchSize)
		if err != nil {
			_, _ = s.store.SQL.ExecContext(ctx, upsertState, "failed", lastID, scannedTotal, insertedTotal, now, nil, err.Error())
			return s.GetQuotaBackfillStatus(ctx), err
		}

		var batch []evRow
		for rows.Next() {
			var r evRow
			if sErr := rows.Scan(&r.id, &r.acctID, &r.evSubID, &r.requestedAt, &r.httpStatus, &r.headersJSON); sErr != nil {
				rows.Close()
				_, _ = s.store.SQL.ExecContext(ctx, upsertState, "failed", lastID, scannedTotal, insertedTotal, now, nil, sErr.Error())
				return s.GetQuotaBackfillStatus(ctx), sErr
			}
			batch = append(batch, r)
		}
		if rErr := rows.Err(); rErr != nil {
			rows.Close()
			_, _ = s.store.SQL.ExecContext(ctx, upsertState, "failed", lastID, scannedTotal, insertedTotal, now, nil, rErr.Error())
			return s.GetQuotaBackfillStatus(ctx), rErr
		}
		rows.Close()

		if len(batch) == 0 {
			break
		}

		tx, err := s.store.SQL.BeginTx(ctx, nil)
		if err != nil {
			_, _ = s.store.SQL.ExecContext(ctx, upsertState, "failed", lastID, scannedTotal, insertedTotal, now, nil, err.Error())
			return s.GetQuotaBackfillStatus(ctx), err
		}

		var batchInserted int64
		for _, ev := range batch {
			lastID = ev.id
			scannedTotal++
			if ev.acctID == "" || ev.headersJSON == "" || ev.headersJSON == "{}" {
				continue
			}
			var safeHeaders map[string]string
			if uErr := json.Unmarshal([]byte(ev.headersJSON), &safeHeaders); uErr != nil || len(safeHeaders) == 0 {
				continue
			}

			// Verify effective subscription link at observation time; only fall back to
			// event's recorded subscription_id when the account has NO link history at all,
			// and never create a fake subscription for unlinked events (P1.5).
			resolvedSubID := s.resolveSubscriptionForAccountAt(ctx, tx, ev.acctID, ev.requestedAt)
			if resolvedSubID == "" && ev.evSubID != "" {
				var linkCount int
				_ = tx.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM account_subscription_links WHERE upstream_account_id = ?`), ev.acctID).Scan(&linkCount)
				if linkCount == 0 {
					var exists string
					if qErr := tx.QueryRowContext(ctx, s.store.Rebind(`SELECT id FROM subscriptions WHERE id = ?`), ev.evSubID).Scan(&exists); qErr == nil {
						resolvedSubID = exists
					}
				}
			}

			evID := ev.id
			n, iErr := s.insertParsedHeaderQuotas(ctx, tx, ev.acctID, resolvedSubID, ev.requestedAt, &evID, safeHeaders, ev.httpStatus)
			if iErr != nil {
				_ = tx.Rollback()
				_, _ = s.store.SQL.ExecContext(ctx, upsertState, "failed", lastID, scannedTotal, insertedTotal, now, nil, iErr.Error())
				return s.GetQuotaBackfillStatus(ctx), iErr
			}
			batchInserted += n
		}

		insertedTotal += batchInserted
		if _, err := tx.ExecContext(ctx, upsertState, "in_progress", lastID, scannedTotal, insertedTotal, now, nil, ""); err != nil {
			_ = tx.Rollback()
			return s.GetQuotaBackfillStatus(ctx), err
		}
		if err := tx.Commit(); err != nil {
			return s.GetQuotaBackfillStatus(ctx), err
		}

		if len(batch) < batchSize {
			break
		}
	}

	completedAt := s.nowMs()
	if _, err := s.store.SQL.ExecContext(ctx, upsertState, "complete", lastID, scannedTotal, insertedTotal, now, completedAt, ""); err != nil {
		return s.GetQuotaBackfillStatus(ctx), err
	}
	return s.GetQuotaBackfillStatus(ctx), nil
}

func (s *Server) handleRunQuotaBackfill(w http.ResponseWriter, r *http.Request) {
	var body struct {
		FullRescan bool `json:"full_rescan"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body)
	}
	st, err := s.RunQuotaBackfill(r.Context(), body.FullRescan)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "quota_backfill": st})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "quota_backfill": st})
}
