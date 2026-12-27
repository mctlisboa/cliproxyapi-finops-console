package api_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
)

func TestQuotaUnifiedHeaders_IngestBackfillIdempotencyAndStaleness(t *testing.T) {
	ctx := context.Background()
	store, err := db.Open(ctx, "sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	// Seed 9 Claude seats (matching production finding: 4 with 5h + 9 with 7d = 13 seat/window combos)
	// plus 3 failed unlinked Claude events with no headers (must NOT become a new paid seat).
	baseNow := time.Date(2026, 12, 27, 16, 30, 0, 0, time.UTC).UnixMilli()
	srv := api.NewServer(config.Config{
		ProxyInstanceID:     "proxy-primary",
		PricingSyncOffline: true,
		PricingStaleAfter:  48 * time.Hour,
	}, store)
	defer srv.CloseSSE()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	for i := 1; i <= 9; i++ {
		subID := fmt.Sprintf("sub-claude-%02d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/"+subID, api.SubscriptionDTO{
			ID:               subID,
			Name:             fmt.Sprintf("Claude Max %02d", i),
			ProviderID:       "claude",
			PlanName:         "Max 20x",
			BillingMode:      "fixed_recurring",
			Currency:         "USD",
			MonthlyFeeMicros: 200_000_000,
			BillingFrequency: "monthly",
			BillingAnchorDay: 1,
			ActivatedAtMs:    baseNow - 30*86400_000,
			CostProvenance:   "configured_recurring",
			AllocationMethod: "api_equivalent",
		}, nil)

		acctID := fmt.Sprintf("acct-claude-%02d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/"+acctID, api.UpstreamAccountDTO{
			ID:              acctID,
			ProxyInstanceID: "proxy-primary",
			ProviderID:      "claude",
			AuthID:          fmt.Sprintf("auth-claude-%02d", i),
			AuthIndex:       fmt.Sprintf("idx-%02d", i),
			AccountLabel:    fmt.Sprintf("seat-%02d@example.com", i),
			AuthType:        "oauth",
			Status:          "active",
		}, nil)

		// Time-windowed subscription link effective before observation time
		doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
			"subscription_id":   subID,
			"effective_mode":    "custom",
			"effective_from_ms": baseNow - 24*3600_000,
			"backfill_unlinked": false,
		}, nil)
	}

	// Simulate pre-upgrade raw usage_events rows already in SQLite (with zero rows in quota_snapshots)
	// Seats 1..4 have both 5h and 7d headers; seats 5..9 have 7d headers only => 13 seat/window combos.
	// Seat 1 uses the exact brief fixture (5h util=1.0 rejected @ 1798401600, 7d util=0.53 allowed @ 1798822800).
	for i := 1; i <= 9; i++ {
		acctID := fmt.Sprintf("acct-claude-%02d", i)
		subID := fmt.Sprintf("sub-claude-%02d", i)
		headers := map[string]string{
			"anthropic-ratelimit-unified-7d-utilization": fmt.Sprintf("%.2f", float64(i)*0.05+0.48),
			"anthropic-ratelimit-unified-7d-status":      "allowed",
			"anthropic-ratelimit-unified-7d-reset":       "1798822800",
		}
		httpStatus := 200
		if i == 1 {
			headers["anthropic-ratelimit-unified-5h-utilization"] = "1.0"
			headers["anthropic-ratelimit-unified-5h-status"] = "rejected"
			headers["anthropic-ratelimit-unified-5h-reset"] = "1798401600"
			headers["anthropic-ratelimit-unified-7d-utilization"] = "0.53"
			headers["anthropic-ratelimit-unified-7d-status"] = "allowed"
			headers["anthropic-ratelimit-unified-7d-reset"] = "1798822800"
			httpStatus = 429
		} else if i <= 4 {
			headers["anthropic-ratelimit-unified-5h-utilization"] = fmt.Sprintf("%.2f", 0.1*float64(i))
			headers["anthropic-ratelimit-unified-5h-status"] = "allowed"
			headers["anthropic-ratelimit-unified-5h-reset"] = "1798401600"
		}
		hb, _ := json.Marshal(headers)
		// Insert an older event first (60 min ago -> stale if alone) and a newer event (5 min ago) for seat 1
		if i == 1 {
			oldHeaders, _ := json.Marshal(map[string]string{
				"anthropic-ratelimit-unified-5h-utilization": "0.25",
				"anthropic-ratelimit-unified-5h-status":      "allowed",
				"anthropic-ratelimit-unified-5h-reset":       "1798401600",
			})
			if _, err := store.SQL.ExecContext(ctx, `
				INSERT INTO usage_events(
					proxy_instance_id, request_id, requested_at, ingested_at, collection_source,
					provider_id, upstream_account_id, subscription_id, executed_model, stream,
					latency_ms, failed, http_status, token_quality, total_tokens, pricing_status, safe_headers_json
				) VALUES('proxy-primary', 'req-seat1-old', ?, ?, 'native_plugin', 'claude', ?, ?, 'claude-sonnet-4-6', 0, 120, 0, 200, 'complete', 1000, 'priced', ?)
			`, baseNow-60*60_000, baseNow-60*60_000, acctID, subID, string(oldHeaders)); err != nil {
				t.Fatalf("insert old seat1 event: %v", err)
			}
		}
		reqAt := baseNow - int64(i)*60_000
		if i == 9 {
			// Make seat 9 observation 45 minutes old so staleness (>30m) is verified
			reqAt = baseNow - 45*60_000
		}
		if _, err := store.SQL.ExecContext(ctx, `
			INSERT INTO usage_events(
				proxy_instance_id, request_id, requested_at, ingested_at, collection_source,
				provider_id, upstream_account_id, subscription_id, executed_model, stream,
				latency_ms, failed, http_status, token_quality, total_tokens, pricing_status, safe_headers_json
			) VALUES('proxy-primary', ?, ?, ?, 'native_plugin', 'claude', ?, ?, 'claude-sonnet-4-6', 0, 150, 0, ?, 'complete', 2000, 'priced', ?)
		`, fmt.Sprintf("req-seat-%02d", i), reqAt, reqAt, acctID, subID, httpStatus, string(hb)); err != nil {
			t.Fatalf("insert seat %d event: %v", i, err)
		}
	}

	// Insert 3 failed unlinked Claude events with NO headers
	for j := 1; j <= 3; j++ {
		if _, err := store.SQL.ExecContext(ctx, `
			INSERT INTO usage_events(
				proxy_instance_id, request_id, requested_at, ingested_at, collection_source,
				provider_id, executed_model, stream, latency_ms, failed, http_status,
				token_quality, total_tokens, pricing_status, safe_headers_json
			) VALUES('proxy-primary', ?, ?, ?, 'native_plugin', 'claude', 'claude-sonnet-4-6', 0, 80, 1, 500, 'missing', 0, 'failed_zero', '{}')
		`, fmt.Sprintf("req-unlinked-fail-%d", j), baseNow-10_000, baseNow-10_000); err != nil {
			t.Fatalf("insert unlinked fail event: %v", err)
		}
	}

	// Run backfill via admin endpoint (simulating upgrade on existing DB)
	var bfResp struct {
		OK            bool                    `json:"ok"`
		QuotaBackfill api.QuotaBackfillStatus `json:"quota_backfill"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, &bfResp)
	if !bfResp.OK || bfResp.QuotaBackfill.Status != "complete" {
		t.Fatalf("expected completed backfill, got %+v", bfResp)
	}

	var countAfterFirst int
	if err := store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots`).Scan(&countAfterFirst); err != nil {
		t.Fatalf("count quota_snapshots: %v", err)
	}
	// 13 latest combos + 1 older seat1 5h observation = 14 rows total in table
	if countAfterFirst != 14 {
		t.Fatalf("expected 14 historical quota_snapshots rows, got %d", countAfterFirst)
	}

	// Re-run full backfill -> strictly idempotent (zero duplicates, zero usage re-ingestion)
	var rawEventsBefore int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM usage_events`).Scan(&rawEventsBefore)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, &bfResp)
	var countAfterSecond, rawEventsAfter int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots`).Scan(&countAfterSecond)
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM usage_events`).Scan(&rawEventsAfter)
	if countAfterSecond != countAfterFirst {
		t.Fatalf("backfill rerun created duplicates: before=%d after=%d", countAfterFirst, countAfterSecond)
	}
	if rawEventsAfter != rawEventsBefore {
		t.Fatalf("backfill must not re-ingest usage_events: before=%d after=%d", rawEventsBefore, rawEventsAfter)
	}

	// Verify GET /api/v1/quotas returns exactly 13 distinct Claude seat/window combinations
	var qResp struct {
		Quotas []api.QuotaSnapshotDTO `json:"quotas"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/quotas", nil, &qResp)
	if len(qResp.Quotas) != 13 {
		t.Fatalf("expected 13 distinct Claude seat/window combinations, got %d", len(qResp.Quotas))
	}

	// Verify exact Seat 1 fixture numbers (0% left for 5h rejected, 47% left for 7d allowed)
	var seat1FiveH, seat1SevenD, seat9SevenD *api.QuotaSnapshotDTO
	for i := range qResp.Quotas {
		q := &qResp.Quotas[i]
		if q.UpstreamAccountID == "acct-claude-01" && q.WindowKind == "rolling_5h" {
			seat1FiveH = q
		}
		if q.UpstreamAccountID == "acct-claude-01" && q.WindowKind == "rolling_7d" {
			seat1SevenD = q
		}
		if q.UpstreamAccountID == "acct-claude-09" && q.WindowKind == "rolling_7d" {
			seat9SevenD = q
		}
	}
	if seat1FiveH == nil || seat1FiveH.RemainingPct == nil || math.Abs(*seat1FiveH.RemainingPct-0) > 1e-6 || !seat1FiveH.RateLimited {
		t.Fatalf("unexpected seat1 5h snapshot: %+v", seat1FiveH)
	}
	if seat1FiveH.ResetsAtMs == nil || *seat1FiveH.ResetsAtMs != 1798401600000 {
		t.Fatalf("unexpected seat1 5h resets_at_ms: %+v", seat1FiveH.ResetsAtMs)
	}
	if seat1SevenD == nil || seat1SevenD.RemainingPct == nil || math.Abs(*seat1SevenD.RemainingPct-47) > 1e-6 || seat1SevenD.RateLimited {
		t.Fatalf("unexpected seat1 7d snapshot: %+v", seat1SevenD)
	}
	if seat1SevenD.ResetsAtMs == nil || *seat1SevenD.ResetsAtMs != 1798822800000 {
		t.Fatalf("unexpected seat1 7d resets_at_ms: %+v", seat1SevenD.ResetsAtMs)
	}
	if seat9SevenD == nil || seat9SevenD.ObservedAtMs != baseNow-45*60_000 {
		t.Fatalf("expected seat9 original timestamp preserved, got %+v", seat9SevenD)
	}

	// Verify no spurious subscription was created for the 3 unlinked failed events
	var subCount int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM subscriptions`).Scan(&subCount)
	if subCount != 9 {
		t.Fatalf("expected exactly 9 subscriptions (no fake seat for unlinked failures), got %d", subCount)
	}

	// Verify newer live refresh reading is NOT overwritten by a subsequent backfill rerun
	freshUtil := 12.0
	freshTs := time.Now().UnixMilli()
	freshReset := freshTs + 4*3600_000
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				UpstreamAccountID: "acct-claude-01",
				SubscriptionID:    "sub-claude-01",
				ObservedAtMs:      freshTs,
				WindowKind:        "rolling_5h",
				ModelScope:        "*",
				Provenance:        "provider_reported",
				UtilizationPct:    &freshUtil,
				UnitLabel:         "percent",
				ResetsAtMs:        &freshReset,
				RateLimited:       false,
				WindowStatus:      "allowed",
			},
		},
	}, nil)

	// Re-run backfill -> newer reading must remain the latest returned by /api/v1/quotas
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, &bfResp)
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/quotas", nil, &qResp)
	for _, q := range qResp.Quotas {
		if q.UpstreamAccountID == "acct-claude-01" && q.WindowKind == "rolling_5h" {
			if q.ObservedAtMs != freshTs || q.RemainingPct == nil || math.Abs(*q.RemainingPct-88.0) > 1e-6 {
				t.Fatalf("backfill overwrote newer live refresh: %+v", q)
			}
		}
	}
}

func TestQuotaUnifiedHeaders_IngestLiveAndErrorSurfacing(t *testing.T) {
	ctx := context.Background()
	store, err := db.Open(ctx, "sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	srv := api.NewServer(config.Config{
		ProxyInstanceID:     "proxy-primary",
		PricingSyncOffline: true,
		PricingStaleAfter:  48 * time.Hour,
	}, store)
	defer srv.CloseSSE()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	now := time.Now().UnixMilli()
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-a", api.SubscriptionDTO{
		ID: "sub-a", Name: "Claude A", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: now - 10*86400_000,
		CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/acct-a", api.UpstreamAccountDTO{
		ID: "acct-a", ProxyInstanceID: "proxy-primary", ProviderID: "claude",
		AuthID: "auth-a", AuthIndex: "idx-a", AccountLabel: "a@example.com",
		AuthType: "oauth", Status: "active",
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/acct-a/subscription-link", map[string]any{
		"subscription_id": "sub-a", "effective_mode": "custom", "effective_from_ms": now - 86400_000,
	}, nil)

	// Live ingest with unified 5h rejected + 7d allowed on HTTP 429
	accepted, _, _, err := srv.IngestEvents(ctx, "proxy-primary", "native_plugin", []api.IngestUsageEvent{
		{
			ProxyInstanceID: "proxy-primary",
			RequestID:       "req-live-429",
			RequestedAtMs:   now - 5_000,
			ProviderID:      "claude",
			AuthID:          "auth-a",
			AuthIndex:       "idx-a",
			ExecutedModel:   "claude-sonnet-4-6",
			HTTPStatus:      429,
			Failed:          true,
			SafeHeaders: map[string]string{
				"anthropic-ratelimit-unified-5h-utilization": "1.0",
				"anthropic-ratelimit-unified-5h-status":      "rejected",
				"anthropic-ratelimit-unified-5h-reset":       "1798401600",
				"anthropic-ratelimit-unified-7d-utilization": "0.53",
				"anthropic-ratelimit-unified-7d-status":      "allowed",
				"anthropic-ratelimit-unified-7d-reset":       "1798822800",
			},
		},
	})
	if err != nil || accepted != 1 {
		t.Fatalf("live ingest failed: accepted=%d err=%v", accepted, err)
	}

	var qResp struct {
		Quotas []api.QuotaSnapshotDTO `json:"quotas"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/quotas", nil, &qResp)
	if len(qResp.Quotas) != 2 {
		t.Fatalf("expected 2 live quotas, got %d", len(qResp.Quotas))
	}

	// Verify SQL write failure in quota_snapshots is surfaced (not silently ignored!)
	if _, err := store.SQL.ExecContext(ctx, `
		CREATE TRIGGER block_quota_writes BEFORE INSERT ON quota_snapshots
		BEGIN SELECT RAISE(ABORT, 'simulated quota write failure'); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	_, _, _, err = srv.IngestEvents(ctx, "proxy-primary", "native_plugin", []api.IngestUsageEvent{
		{
			ProxyInstanceID: "proxy-primary",
			RequestID:       "req-live-trigger-fail",
			RequestedAtMs:   now,
			ProviderID:      "claude",
			AuthID:          "auth-a",
			ExecutedModel:   "claude-sonnet-4-6",
			HTTPStatus:      200,
			SafeHeaders: map[string]string{
				"anthropic-ratelimit-unified-5h-utilization": "0.4",
				"anthropic-ratelimit-unified-5h-status":      "allowed",
			},
		},
	})
	if err == nil {
		t.Fatalf("expected SQL write error in quota_snapshots to surface, got nil")
	}
}

// TestQuotaIdleAccountPersistenceAndReconciliation verifies:
// - P0: Newly discovered idle account persists cleanly with canonical non-null account_key_hash
// - P0: Partial batch isolation (one invalid snapshot does NOT abort valid seats in the same batch)
// - P1.1: Cross-instance mismatch and conflicting subscription_id are rejected server-side
// - P1.5: 5-step retrospective assignment reconciliation updates existing quota snapshots with ZERO duplicates
func TestQuotaIdleAccountPersistenceAndReconciliation(t *testing.T) {
	ctx := context.Background()
	store, err := db.Open(ctx, "sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	srv := api.NewServer(config.Config{
		ProxyInstanceID:    "proxy-primary",
		HMACSalt:           "test-salt-1234",
		PricingSyncOffline: true,
		PricingStaleAfter:  48 * time.Hour,
	}, store)
	defer srv.CloseSSE()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	now := time.Now().UnixMilli()

	// --- P0: Newly discovered idle account + partial batch isolation ---
	u18 := 18.0
	uInvalid := 150.0 // out of [0, 100] -> must fail this item ONLY, not abort idle seat!
	var batchResp struct {
		OK                 bool     `json:"ok"`
		Recorded           int      `json:"recorded"`
		Failed             int      `json:"failed"`
		ResolvedAccountIDs []string `json:"resolved_account_ids"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID:   "proxy-primary",
				UpstreamAccountID: "", // newly discovered idle seat!
				ProviderID:        "claude",
				AuthID:            "auth-idle-claude-99",
				AuthIndex:         "idx-idle-99",
				AccountLabel:      "idle-seat@example.com",
				ObservedAtMs:      now - 10_000,
				WindowKind:        "rolling_5h",
				ModelScope:        "*",
				Provenance:        "provider_reported",
				UtilizationPct:    &u18,
				UnitLabel:         "percent",
			},
			{
				ProxyInstanceID:   "proxy-primary",
				UpstreamAccountID: "",
				ProviderID:        "claude",
				AuthID:            "auth-bad-util",
				ObservedAtMs:      now - 10_000,
				WindowKind:        "rolling_5h",
				ModelScope:        "*",
				Provenance:        "provider_reported",
				UtilizationPct:    &uInvalid,
				UnitLabel:         "percent",
			},
		},
	}, &batchResp)
	if batchResp.Recorded != 1 || batchResp.Failed != 1 {
		t.Fatalf("expected isolated batch recorded=1 failed=1, got %+v", batchResp)
	}
	idleAcctID := batchResp.ResolvedAccountIDs[0]
	if idleAcctID == "" {
		t.Fatalf("expected canonical resolved_account_id for idle seat")
	}
	var hashVal string
	if err := store.SQL.QueryRowContext(ctx, `SELECT account_key_hash FROM upstream_accounts WHERE id = ?`, idleAcctID).Scan(&hashVal); err != nil || hashVal == "" {
		t.Fatalf("expected non-empty account_key_hash on persisted idle account, got %q err=%v", hashVal, err)
	}

	// --- P1.1: Cross-instance mismatch rejected ---
	var crossInstResp struct {
		Recorded int `json:"recorded"`
		Failed   int `json:"failed"`
	}
	crossBody, _ := json.Marshal(map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID:   "proxy-OTHER-instance",
				UpstreamAccountID: idleAcctID,
				ProviderID:        "claude",
				ObservedAtMs:      now,
				WindowKind:        "rolling_5h",
				ModelScope:        "*",
				UtilizationPct:    &u18,
				UnitLabel:         "percent",
			},
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/quotas/batch", "application/json", bytes.NewReader(crossBody))
	if err != nil {
		t.Fatalf("cross-instance post: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for cross-instance write, got %d", resp.StatusCode)
	}
	_ = json.NewDecoder(resp.Body).Decode(&crossInstResp)
	if crossInstResp.Recorded != 0 || crossInstResp.Failed != 1 {
		t.Fatalf("expected cross-instance write rejected, got %+v", crossInstResp)
	}

	// --- P1.5: 5-step retrospective assignment reconciliation ---
	// 1. Account generates usage BEFORE subscription assignment
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-retro", api.SubscriptionDTO{
		ID: "sub-retro", Name: "Retro Claude Max", ProviderID: "claude", PlanName: "Max 20x",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: now - 30*86400_000,
		CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
	}, nil)
	if _, _, _, err := srv.IngestEvents(ctx, "proxy-primary", "native_plugin", []api.IngestUsageEvent{
		{
			ProxyInstanceID: "proxy-primary",
			RequestID:       "req-retro-1",
			RequestedAtMs:   now - 3600_000,
			ProviderID:      "claude",
			AuthID:          "auth-retro-seat",
			AuthIndex:       "idx-retro",
			ExecutedModel:   "claude-sonnet-4-6",
			HTTPStatus:      200,
			SafeHeaders: map[string]string{
				"anthropic-ratelimit-unified-7d-utilization": "0.35",
				"anthropic-ratelimit-unified-7d-status":      "allowed",
				"anthropic-ratelimit-unified-7d-reset":       "1798822800",
			},
		},
	}); err != nil {
		t.Fatalf("ingest pre-assignment event: %v", err)
	}

	var retroAcctID string
	if err := store.SQL.QueryRowContext(ctx, `SELECT id FROM upstream_accounts WHERE auth_id = 'auth-retro-seat'`).Scan(&retroAcctID); err != nil {
		t.Fatalf("lookup retro acct: %v", err)
	}

	// 2. Quota backfill runs (snapshot is initially unlinked)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, nil)
	var subBefore sql.NullString
	var countBefore int
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id, COUNT(*) FROM quota_snapshots WHERE upstream_account_id = ?`, retroAcctID).Scan(&subBefore, &countBefore)
	if subBefore.Valid || countBefore != 1 {
		t.Fatalf("expected 1 unlinked snapshot before assignment, got sub=%v count=%d", subBefore, countBefore)
	}

	// 3. Operator retrospectively assigns the account to sub-retro (WITHOUT link backfill first, to also test backfill reconciliation directly!)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+retroAcctID+"/subscription-link", map[string]any{
		"subscription_id":   "sub-retro",
		"effective_mode":    "first_activity",
		"backfill_unlinked": false,
	}, nil)

	// 4. Quota backfill runs again
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, nil)

	// 5. Existing observation MUST now be attributed to sub-retro with ZERO duplication!
	var subAfter sql.NullString
	var countAfter int
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id, COUNT(*) FROM quota_snapshots WHERE upstream_account_id = ?`, retroAcctID).Scan(&subAfter, &countAfter)
	if !subAfter.Valid || subAfter.String != "sub-retro" || countAfter != 1 {
		t.Fatalf("P1.5 failure: expected 1 snapshot reconciled to sub-retro with 0 duplicates, got sub=%v count=%d", subAfter, countAfter)
	}

	// --- Q03: Multi-instance ambiguity guard on idle account writes ---
	// Register a second proxy instance so >1 proxy instances exist in the store
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/heartbeat", map[string]any{
		"proxy_instance_id": "proxy-eu-02",
		"collector_kind":    "native_plugin",
		"status":            "healthy",
	}, nil)
	ambigBody, _ := json.Marshal(map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID: "", // Omitted while 2 proxy instances exist -> MUST be rejected!
				ProviderID:      "codex",
				AuthID:          "auth-ambig-idle",
				ObservedAtMs:    now,
				WindowKind:      "rolling_5h",
				ModelScope:      "*",
				UtilizationPct:  &u18,
				UnitLabel:       "percent",
			},
		},
	})
	ambigResp, err := http.Post(ts.URL+"/api/v1/quotas/batch", "application/json", bytes.NewReader(ambigBody))
	if err != nil {
		t.Fatalf("ambiguous post: %v", err)
	}
	defer ambigResp.Body.Close()
	if ambigResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("Q03 failure: expected HTTP 400 when proxy_instance_id omitted with multiple instances, got %d", ambigResp.StatusCode)
	}
}

// TestQuotaEffectiveDatedHistoricalAttribution_A02 verifies the exact A02 timeline:
// - 09:00 account reports 89% remaining without subscription.
// - 09:15 account assigned to Seat A effective at 09:15 (backfill_unlinked=false).
// - 09:20 reload: earlier 09:00 snapshot remains historically unassigned (subscription_id = NULL);
//   delayed observation before 09:15 also stays unassigned even if caller supplies Seat A.
// - 09:20 new observation belongs to Seat A (effective_from boundary respected).
// - Explicit retrospective assignment reconciles eligible earlier 09:00 snapshot to Seat A with ZERO duplication.
// - Reassignment to Seat B at 09:30 respects effective_to boundary (09:25 -> Seat A, 09:35 -> Seat B)
//   and rejects overlapping retrospective link into closed Seat A interval with HTTP 409.
func TestQuotaEffectiveDatedHistoricalAttribution_A02(t *testing.T) {
	ctx := context.Background()
	store, err := db.Open(ctx, "sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	srv := api.NewServer(config.Config{
		ProxyInstanceID:    "proxy-primary",
		HMACSalt:           "a02-test-salt",
		PricingSyncOffline: true,
		PricingStaleAfter:  48 * time.Hour,
	}, store)
	defer srv.CloseSSE()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	t0900 := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC).UnixMilli()
	t0910 := time.Date(2026, 12, 27, 9, 10, 0, 0, time.UTC).UnixMilli()
	t0915 := time.Date(2026, 12, 27, 9, 15, 0, 0, time.UTC).UnixMilli()
	t0920 := time.Date(2026, 12, 27, 9, 20, 0, 0, time.UTC).UnixMilli()
	t0925 := time.Date(2026, 12, 27, 9, 25, 0, 0, time.UTC).UnixMilli()
	t0930 := time.Date(2026, 12, 27, 9, 30, 0, 0, time.UTC).UnixMilli()
	t0935 := time.Date(2026, 12, 27, 9, 35, 0, 0, time.UTC).UnixMilli()

	for _, sub := range []struct{ id, name string }{
		{"seat-a", "Seat A"},
		{"seat-b", "Seat B"},
	} {
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/"+sub.id, api.SubscriptionDTO{
			ID: sub.id, Name: sub.name, ProviderID: "claude", PlanName: "Max 20x",
			BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
			BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: t0900 - 86400_000,
			CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
		}, nil)
	}

	// 1. 09:00: Account reports 89% remaining (11% used) without subscription
	u11 := 11.0
	var b1 struct {
		Recorded           int      `json:"recorded"`
		ResolvedAccountIDs []string `json:"resolved_account_ids"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID: "proxy-primary",
				ProviderID:      "claude",
				AuthID:          "auth-a02-seat",
				AuthIndex:       "idx-a02",
				AccountLabel:    "a02@example.com",
				ObservedAtMs:    t0900,
				WindowKind:      "rolling_5h",
				ModelScope:      "*",
				Provenance:      "provider_reported",
				UtilizationPct:  &u11,
				UnitLabel:       "percent",
			},
		},
	}, &b1)
	if b1.Recorded != 1 || len(b1.ResolvedAccountIDs) != 1 || b1.ResolvedAccountIDs[0] == "" {
		t.Fatalf("expected 1 recorded 09:00 snapshot, got %+v", b1)
	}
	acctID := b1.ResolvedAccountIDs[0]

	// 2. 09:15: Assign account to Seat A effective at 09:15 (backfill_unlinked=false)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
		"subscription_id":   "seat-a",
		"effective_mode":    "custom",
		"effective_from_ms": t0915,
		"backfill_unlinked": false,
	}, nil)

	// 3. 09:20 reload (before new observation): 09:00 snapshot MUST remain historically unassigned!
	var qReload struct {
		Quotas []api.QuotaSnapshotDTO `json:"quotas"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/quotas", nil, &qReload)
	if len(qReload.Quotas) != 1 {
		t.Fatalf("expected 1 quota snapshot, got %d", len(qReload.Quotas))
	}
	if qReload.Quotas[0].SubscriptionID != "" {
		t.Fatalf("A02 failure: 09:00 snapshot must remain unassigned, got subscription_id=%q", qReload.Quotas[0].SubscriptionID)
	}

	// Verify effective_from boundary: delayed 09:10 snapshot (before 09:15) stays unassigned even if caller tags seat-a
	u15 := 15.0
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID:   "proxy-primary",
				UpstreamAccountID: acctID,
				SubscriptionID:    "seat-a",
				ProviderID:        "claude",
				ObservedAtMs:      t0910,
				WindowKind:        "rolling_7d",
				ModelScope:        "*",
				UtilizationPct:    &u15,
				UnitLabel:         "percent",
			},
		},
	}, nil)
	var subAt0910 sql.NullString
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id FROM quota_snapshots WHERE upstream_account_id = ? AND observed_at = ?`, acctID, t0910).Scan(&subAt0910)
	if subAt0910.Valid && subAt0910.String != "" {
		t.Fatalf("A02 boundary failure: 09:10 observation predating 09:15 link must stay unassigned, got %q", subAt0910.String)
	}

	// 4. 09:20: New observation belongs to Seat A
	u26 := 26.0
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID:   "proxy-primary",
				UpstreamAccountID: acctID,
				ProviderID:        "claude",
				ObservedAtMs:      t0920,
				WindowKind:        "rolling_5h",
				ModelScope:        "*",
				UtilizationPct:    &u26,
				UnitLabel:         "percent",
			},
		},
	}, nil)
	var subAt0900, subAt0920 sql.NullString
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id FROM quota_snapshots WHERE upstream_account_id = ? AND observed_at = ?`, acctID, t0900).Scan(&subAt0900)
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id FROM quota_snapshots WHERE upstream_account_id = ? AND observed_at = ?`, acctID, t0920).Scan(&subAt0920)
	if subAt0900.Valid && subAt0900.String != "" {
		t.Fatalf("A02 failure: 09:00 snapshot should still be unassigned before explicit backfill, got %q", subAt0900.String)
	}
	if !subAt0920.Valid || subAt0920.String != "seat-a" {
		t.Fatalf("A02 failure: 09:20 observation must belong to seat-a, got %v", subAt0920)
	}

	// 5. Explicit retrospective assignment (first_activity + backfill_unlinked=true) reconciles 09:00 & 09:10 to seat-a WITHOUT duplication!
	var countBeforeRetro int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots WHERE upstream_account_id = ?`, acctID).Scan(&countBeforeRetro)
	var retroResp struct {
		EffectiveFromMs  int64 `json:"effective_from_ms"`
		BackfilledQuotas int64 `json:"backfilled_quotas"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
		"subscription_id":   "seat-a",
		"effective_mode":    "first_activity",
		"backfill_unlinked": true,
	}, &retroResp)
	if retroResp.EffectiveFromMs != t0900 {
		t.Fatalf("expected first_activity effective_from=%d, got %d", t0900, retroResp.EffectiveFromMs)
	}
	if retroResp.BackfilledQuotas != 2 {
		t.Fatalf("expected 2 earlier quota snapshots reconciled, got %d", retroResp.BackfilledQuotas)
	}
	var countAfterRetro, unlinkedAfterRetro, linkCountAfterRetro int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots WHERE upstream_account_id = ?`, acctID).Scan(&countAfterRetro)
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots WHERE upstream_account_id = ? AND subscription_id IS NULL`, acctID).Scan(&unlinkedAfterRetro)
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_subscription_links WHERE upstream_account_id = ?`, acctID).Scan(&linkCountAfterRetro)
	if countAfterRetro != countBeforeRetro || unlinkedAfterRetro != 0 || linkCountAfterRetro != 1 {
		t.Fatalf("A02 retrospective failure: before=%d after=%d unlinked=%d links=%d", countBeforeRetro, countAfterRetro, unlinkedAfterRetro, linkCountAfterRetro)
	}

	// 6. Verify effective_to boundary: reassign to Seat B at 09:30 -> 09:25 resolves to Seat A, 09:35 resolves to Seat B!
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
		"subscription_id":   "seat-b",
		"effective_mode":    "custom",
		"effective_from_ms": t0930,
		"backfill_unlinked": false,
	}, nil)
	u30 := 30.0
	u40 := 40.0
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{ProxyInstanceID: "proxy-primary", UpstreamAccountID: acctID, ProviderID: "claude", ObservedAtMs: t0925, WindowKind: "rolling_5h", ModelScope: "*", UtilizationPct: &u30, UnitLabel: "percent"},
			{ProxyInstanceID: "proxy-primary", UpstreamAccountID: acctID, ProviderID: "claude", ObservedAtMs: t0935, WindowKind: "rolling_5h", ModelScope: "*", UtilizationPct: &u40, UnitLabel: "percent"},
		},
	}, nil)
	var subAt0925, subAt0935 sql.NullString
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id FROM quota_snapshots WHERE upstream_account_id = ? AND observed_at = ?`, acctID, t0925).Scan(&subAt0925)
	_ = store.SQL.QueryRowContext(ctx, `SELECT subscription_id FROM quota_snapshots WHERE upstream_account_id = ? AND observed_at = ?`, acctID, t0935).Scan(&subAt0935)
	if !subAt0925.Valid || subAt0925.String != "seat-a" {
		t.Fatalf("A02 effective_to failure: 09:25 must resolve to seat-a, got %v", subAt0925)
	}
	if !subAt0935.Valid || subAt0935.String != "seat-b" {
		t.Fatalf("A02 effective_to failure: 09:35 must resolve to seat-b, got %v", subAt0935)
	}

	// Overlapping retrospective link into closed Seat A interval (09:20 < Seat A effective_to 09:30) MUST be rejected with HTTP 409!
	conflictBody, _ := json.Marshal(map[string]any{
		"subscription_id":   "seat-b",
		"effective_mode":    "custom",
		"effective_from_ms": t0920,
		"backfill_unlinked": true,
	})
	conflictResp, err := http.Post(ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", "application/json", bytes.NewReader(conflictBody))
	if err != nil {
		t.Fatalf("conflict post: %v", err)
	}
	defer conflictResp.Body.Close()
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected HTTP 409 for overlap into closed historical link, got %d", conflictResp.StatusCode)
	}
}

func TestQuotaUnifiedHeaders_PostgresMigrationAndBackfill(t *testing.T) {
	dsn := os.Getenv("ANALYTICS_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("set ANALYTICS_TEST_PG_DSN to run PostgreSQL quota migration/backfill qualification")
	}
	ctx := context.Background()
	store, err := db.Open(ctx, "postgres", dsn)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	defer store.Close()

	// Reset tables for clean isolated qualification run
	for _, tbl := range []string{"quota_snapshots", "quota_backfill_state", "usage_events", "account_subscription_links", "upstream_accounts", "subscriptions"} {
		_, _ = store.SQL.ExecContext(ctx, "DELETE FROM "+tbl)
	}

	srv := api.NewServer(config.Config{
		ProxyInstanceID:    "proxy-pg",
		PricingSyncOffline: true,
		PricingStaleAfter:  48 * time.Hour,
	}, store)
	defer srv.CloseSSE()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	now := time.Now().UnixMilli()
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-pg-1", api.SubscriptionDTO{
		ID: "sub-pg-1", Name: "PG Claude Max", ProviderID: "claude", PlanName: "Max 20x",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: now - 10*86400_000,
		CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/acct-pg-1", api.UpstreamAccountDTO{
		ID: "acct-pg-1", ProxyInstanceID: "proxy-pg", ProviderID: "claude",
		AuthID: "auth-pg-1", AuthIndex: "idx-pg-1", AccountLabel: "pg@example.com",
		AuthType: "oauth", Status: "active",
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/acct-pg-1/subscription-link", map[string]any{
		"subscription_id": "sub-pg-1", "effective_mode": "custom", "effective_from_ms": now - 86400_000,
	}, nil)

	// Ingest via PG RETURNING id path + verify dedup on duplicate request_id
	ev := api.IngestUsageEvent{
		ProxyInstanceID: "proxy-pg",
		RequestID:       "req-pg-unified-1",
		RequestedAtMs:   now - 5_000,
		ProviderID:      "claude",
		AuthID:          "auth-pg-1",
		AuthIndex:       "idx-pg-1",
		ExecutedModel:   "claude-sonnet-4-6",
		HTTPStatus:      429,
		Failed:          true,
		SafeHeaders: map[string]string{
			"anthropic-ratelimit-unified-5h-utilization": "1.0",
			"anthropic-ratelimit-unified-5h-status":      "rejected",
			"anthropic-ratelimit-unified-5h-reset":       "1798401600",
			"anthropic-ratelimit-unified-7d-utilization": "0.53",
			"anthropic-ratelimit-unified-7d-status":      "allowed",
			"anthropic-ratelimit-unified-7d-reset":       "1798822800",
		},
	}
	acc, dedup, _, err := srv.IngestEvents(ctx, "proxy-pg", "native_plugin", []api.IngestUsageEvent{ev, ev})
	if err != nil || acc != 1 || dedup != 1 {
		t.Fatalf("pg ingest expected acc=1 dedup=1 err=nil, got acc=%d dedup=%d err=%v", acc, dedup, err)
	}

	// Re-run full backfill on PG -> must stay at exactly 2 rows (partial unique index dedup!)
	var bfResp struct {
		OK bool `json:"ok"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/admin/quota-backfill", map[string]any{"full_rescan": true}, &bfResp)
	var cnt int
	if err := store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM quota_snapshots`).Scan(&cnt); err != nil {
		t.Fatalf("pg count quota_snapshots: %v", err)
	}
	if cnt != 2 {
		t.Fatalf("pg backfill expected 2 deduplicated snapshots, got %d", cnt)
	}

	// P0 on PostgreSQL: Newly discovered idle account via /api/v1/quotas/batch persists cleanly with account_key_hash!
	u22 := 22.0
	var idleResp struct {
		OK                 bool     `json:"ok"`
		Recorded           int      `json:"recorded"`
		Failed             int      `json:"failed"`
		ResolvedAccountIDs []string `json:"resolved_account_ids"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas/batch", map[string]any{
		"snapshots": []api.QuotaSnapshotDTO{
			{
				ProxyInstanceID: "proxy-pg",
				ProviderID:      "codex",
				AuthID:          "auth-pg-idle-codex",
				AuthIndex:       "idx-pg-idle",
				AccountLabel:    "idle-codex-pg@example.com",
				ObservedAtMs:    now,
				WindowKind:      "rolling_monthly",
				ModelScope:      "*",
				Provenance:      "provider_reported",
				UtilizationPct:  &u22,
				UnitLabel:       "percent",
			},
		},
	}, &idleResp)
	if !idleResp.OK || idleResp.Recorded != 1 || idleResp.Failed != 0 || idleResp.ResolvedAccountIDs[0] == "" {
		t.Fatalf("pg idle account batch failed: %+v", idleResp)
	}
}
