package api_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
	"github.com/cliproxyapi-finops/analytics/internal/pricing"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

type ux022SummaryResponse struct {
	Overview struct {
		Currency                  string `json:"currency"`
		TotalRequests             int64  `json:"total_requests"`
		PricedRequests            int64  `json:"priced_requests"`
		UnpricedRequests          int64  `json:"unpriced_requests"`
		StaleQuoteRequests        int64  `json:"stale_quote_requests"`
		ActualSpendMicros         *int64 `json:"actual_spend_micros"`
		APIEquivMicros            *int64 `json:"api_equiv_micros"`
		NetSavingsMicros          *int64 `json:"net_savings_micros"`
		CollectionHistoryComplete bool   `json:"collection_history_complete"`
		CollectionHistoryStatus   string `json:"collection_history_status"`
		LatestCollectorStatus     string `json:"latest_collector_status"`
		FinancialReportingStatus  string `json:"financial_reporting_status"`
	} `json:"overview"`
	Reconciliation struct {
		ResidualMicros       *int64 `json:"residual_micros"`
		ScopedResidualMicros *int64 `json:"scoped_residual_micros"`
		Reconciled           bool   `json:"reconciled"`
	} `json:"reconciliation"`
	Subscriptions []struct {
		ID                 string `json:"id"`
		ProratedFeeMicros  int64  `json:"prorated_fee_micros"`
		UnallocatedMicros  int64  `json:"unallocated_micros"`
		APIEquivMicros     int64  `json:"api_equiv_micros"`
		HarnessAllocations []struct {
			HarnessID       string `json:"harness_id"`
			AllocatedMicros int64  `json:"allocated_micros"`
			Requests        int64  `json:"requests"`
		} `json:"harness_allocations"`
	} `json:"subscriptions"`
}

func doReq(t *testing.T, handler http.Handler, method, path string, body any, out any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if raw, ok := body.(string); ok {
			buf.WriteString(raw)
		} else if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode json: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if out != nil && rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), out)
	}
	return rec
}

func newUX022SQLiteServer(t *testing.T, clock func() time.Time, primaryURL, fallbackURL string) (*db.Store, *api.Server, http.Handler, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "ux022.db")
	store, err := db.Open(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cfg := config.Config{
		DBDriver:                "sqlite",
		DBDSN:                   dbPath,
		AllowUnauthenticated:    true,
		HMACSalt:                "ux022-secret-salt-0123456789abcdef",
		PricingSyncOffline:      primaryURL == "" && fallbackURL == "",
		PricingPrimaryURL:       primaryURL,
		PricingFallbackURL:      fallbackURL,
		PricingSyncInterval:     24 * time.Hour,
		PricingStaleAfter:       48 * time.Hour,
		PricingMaxResponseBytes: 10 << 20,
	}
	srv := api.NewServer(cfg, store)
	if clock != nil {
		srv.SetClock(clock)
	}
	t.Cleanup(func() { srv.CloseSSE() })
	return store, srv, srv.Handler(), dbPath
}

// F01: Updating a manual price creates an immutable new version, preserves the previous tariff
// for delayed historical events, and retires (rather than deletes) schedules referenced by events.
func TestUX02_2_F01_ImmutableManualPricingVersionsAndRetirement(t *testing.T) {
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	jan15 := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	feb5 := time.Date(2026, 2, 5, 12, 0, 0, 0, time.UTC)

	now := jan10
	store, _, router, _ := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// 1. Create January negotiated rate ($3.00 / 1M input)
	var v1Resp struct {
		Status  string `json:"status"`
		ID      string `json:"id"`
		Version int    `json:"version"`
	}
	res := doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-custom-anthropic-claude-sonnet-4-5", map[string]any{
		"provider_id":          "anthropic",
		"model_id":             "claude-sonnet-4-5",
		"service_tier":         "standard",
		"currency":             "USD",
		"input_micros_per_1m":  3_000_000,
		"output_micros_per_1m": 15_000_000,
		"cache_read_supported": true,
		"effective_from_ms":    jan1.UnixMilli(),
		"pricing_source":       "custom_override",
		"notes":                "Jan negotiated rate",
	}, &v1Resp)
	if res.Code != http.StatusOK || v1Resp.Version != 1 {
		t.Fatalf("expected v1 override creation, got %d %s", res.Code, res.Body.String())
	}

	// Ingest a Jan 10 event -> must price at $3.00
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "req-jan-10",
			RequestedAtMs: jan10.UnixMilli(), ProviderID: "anthropic",
			ExecutedModel: "claude-sonnet-4-5", InputTokens: 1_000_000, TotalTokens: 1_000_000,
		}},
	}, nil)

	// 2. On Feb 1, update negotiated rate to $2.50 / 1M input, even submitting the EXACT SAME ID!
	now = feb1
	var v2Resp struct {
		Status  string `json:"status"`
		ID      string `json:"id"`
		Version int    `json:"version"`
	}
	res = doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-custom-anthropic-claude-sonnet-4-5", map[string]any{
		"provider_id":          "anthropic",
		"model_id":             "claude-sonnet-4-5",
		"service_tier":         "standard",
		"currency":             "USD",
		"input_micros_per_1m":  2_500_000,
		"output_micros_per_1m": 12_000_000,
		"cache_read_supported": true,
		"effective_from_ms":    feb1.UnixMilli(),
		"pricing_source":       "custom_override",
		"notes":                "Feb negotiated rate",
	}, &v2Resp)
	if res.Code != http.StatusOK || v2Resp.Version != 2 {
		t.Fatalf("expected v2 immutable override, got %d %s", res.Code, res.Body.String())
	}
	if v2Resp.ID == v1Resp.ID {
		t.Fatalf("F01 violation: v2 overwrote v1 ID %q instead of assigning distinct persistent ID", v1Resp.ID)
	}

	// Verify v1 still exists with effective_to = feb1 and original $3.00 rate
	var v1In int64
	var v1To sql.NullInt64
	if err := store.SQL.QueryRow(`SELECT input_micros_per_1m, effective_to FROM pricing_schedules WHERE id = ?`, v1Resp.ID).Scan(&v1In, &v1To); err != nil {
		t.Fatalf("v1 row missing: %v", err)
	}
	if v1In != 3_000_000 || !v1To.Valid || v1To.Int64 != feb1.UnixMilli() {
		t.Fatalf("expected v1 preserved with $3.00 and effective_to=feb1, got in=%d to=%+v", v1In, v1To)
	}

	// 3. In March, receive a delayed Jan 15 event AND a Feb 5 event
	now = time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC)
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{
				ProxyInstanceID: "px1", RequestID: "req-jan-15-delayed",
				RequestedAtMs: jan15.UnixMilli(), ProviderID: "anthropic",
				ExecutedModel: "claude-sonnet-4-5", InputTokens: 1_000_000, TotalTokens: 1_000_000,
			},
			{
				ProxyInstanceID: "px1", RequestID: "req-feb-5",
				RequestedAtMs: feb5.UnixMilli(), ProviderID: "anthropic",
				ExecutedModel: "claude-sonnet-4-5", InputTokens: 1_000_000, TotalTokens: 1_000_000,
			},
		},
	}, nil)

	var jan15Micros, feb5Micros int64
	var jan15Sched, feb5Sched string
	_ = store.SQL.QueryRow(`SELECT api_equiv_micros, pricing_schedule_id FROM usage_events WHERE request_id = 'req-jan-15-delayed'`).Scan(&jan15Micros, &jan15Sched)
	_ = store.SQL.QueryRow(`SELECT api_equiv_micros, pricing_schedule_id FROM usage_events WHERE request_id = 'req-feb-5'`).Scan(&feb5Micros, &feb5Sched)
	if jan15Micros != 3_000_000 || jan15Sched != v1Resp.ID {
		t.Fatalf("F01 violation: delayed Jan 15 event priced at %d (sched=%s), want $3.00 (%s)", jan15Micros, jan15Sched, v1Resp.ID)
	}
	if feb5Micros != 2_500_000 || feb5Sched != v2Resp.ID {
		t.Fatalf("F01 violation: Feb 5 event priced at %d (sched=%s), want $2.50 (%s)", feb5Micros, feb5Sched, v2Resp.ID)
	}

	// 4. Deleting a schedule referenced by usage_events MUST retire it, NEVER physically delete!
	var delRef struct {
		Retired          string `json:"retired"`
		ReferencedEvents int    `json:"referenced_events"`
	}
	res = doReq(t, router, http.MethodDelete, "/api/v1/pricing/"+v1Resp.ID, nil, &delRef)
	if res.Code != http.StatusOK || delRef.Retired != v1Resp.ID || delRef.ReferencedEvents != 2 {
		t.Fatalf("expected referenced schedule to be retired, got %d %s", res.Code, res.Body.String())
	}
	var st string
	if err := store.SQL.QueryRow(`SELECT status FROM pricing_schedules WHERE id = ?`, v1Resp.ID).Scan(&st); err != nil || st != "retired" {
		t.Fatalf("expected v1 preserved with status='retired', got status=%q err=%v", st, err)
	}

	// Deleting an unreferenced schedule physically deletes it
	var unrefResp struct{ ID string `json:"id"` }
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-unused-model", map[string]any{
		"provider_id": "anthropic", "model_id": "unused-temp-model",
		"currency": "USD", "input_micros_per_1m": 1_000_000, "output_micros_per_1m": 2_000_000,
		"effective_from_ms": feb1.UnixMilli(), "pricing_source": "custom_override",
	}, &unrefResp)
	var delUnref struct{ Deleted string `json:"deleted"` }
	res = doReq(t, router, http.MethodDelete, "/api/v1/pricing/"+unrefResp.ID, nil, &delUnref)
	if res.Code != http.StatusOK || delUnref.Deleted != unrefResp.ID {
		t.Fatalf("expected unreferenced schedule physical deletion, got %d %s", res.Code, res.Body.String())
	}
}

// F02: Interrupted repricing across restarts persists min_affected_bucket transactionally with
// each batch, rebuilds ALL affected hourly rollups on resume, and keeps Summary == Request Explorer.
func TestUX02_2_F02_CrashSafeInterruptedRepriceRebuildsAllRollups(t *testing.T) {
	hr1 := time.Date(2026, 2, 10, 10, 0, 0, 0, time.UTC)
	hr2 := time.Date(2026, 2, 10, 11, 0, 0, 0, time.UTC)
	now := time.Date(2026, 2, 11, 12, 0, 0, 0, time.UTC)

	store, srv, router, dbPath := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// Seed 550 initially unpriced events: 300 in hr1, 250 in hr2 (batch size is 500 -> 2 batches!)
	events := make([]api.IngestUsageEvent, 0, 550)
	for i := 0; i < 300; i++ {
		events = append(events, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("r-hr1-%03d", i),
			RequestedAtMs: hr1.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "customprov", ExecutedModel: "reprice-model-x",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for i := 0; i < 250; i++ {
		events = append(events, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("r-hr2-%03d", i),
			RequestedAtMs: hr2.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "customprov", ExecutedModel: "reprice-model-x",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for start := 0; start < len(events); start += 200 {
		end := start + 200
		if end > len(events) {
			end = len(events)
		}
		doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			ProxyInstanceID: "px1", CollectionSource: "native_plugin", Events: events[start:end],
		}, nil)
	}

	// Add override $4.00 / 1M input effective before hr1
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-customprov-reprice-x", map[string]any{
		"provider_id": "customprov", "model_id": "reprice-model-x",
		"currency": "USD", "input_micros_per_1m": 4_000_000, "output_micros_per_1m": 8_000_000,
		"cache_read_supported": true,
		"effective_from_ms":    hr1.Add(-time.Hour).UnixMilli(),
		"pricing_source":       "custom_override",
	}, nil)

	// Preview first (RC01 mandatory preview_digest + max_event_id), then run ONLY 1 batch (500 events)
	// to simulate process crash mid-reprice!
	var f02Prev api.RepricePreviewResponse
	resPrev := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "customprov", "model_id": "reprice-model-x",
	}, &f02Prev)
	if resPrev.Code != http.StatusOK || f02Prev.PreviewDigest == "" {
		t.Fatalf("f02 preview failed: %d %s", resPrev.Code, resPrev.Body.String())
	}
	partialJob, err := srv.ExecuteResumableReprice(context.Background(), api.RepriceRequestDTO{
		ProviderID:    "customprov",
		ModelID:       "reprice-model-x",
		Reason:        "crash recovery test",
		PreviewDigest: f02Prev.PreviewDigest,
		MaxEventID:    &f02Prev.MaxEventID,
		MaxBatches:    1,
	})
	if err != nil {
		t.Fatalf("batch 1 execute: %v", err)
	}
	if partialJob.Status != "in_progress" || partialJob.UpdatedEvents != 500 {
		t.Fatalf("expected interrupted in_progress job after 500 events, got status=%s updated=%d", partialJob.Status, partialJob.UpdatedEvents)
	}
	if partialJob.MinAffectedBucket == nil || *partialJob.MinAffectedBucket != hr1.UnixMilli() {
		t.Fatalf("F02 violation: min_affected_bucket not persisted transactionally, got %+v want %d", partialJob.MinAffectedBucket, hr1.UnixMilli())
	}
	if partialJob.RollupsRebuiltAtMs != nil {
		t.Fatalf("expected rollups_rebuilt_at_ms nil before completion")
	}

	// Simulate full service restart: construct a brand-new Server instance with zero in-memory state!
	restartedStore, err := db.Open(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer restartedStore.Close()
	restartedSrv := api.NewServer(config.Config{
		DBDriver: "sqlite", DBDSN: dbPath, AllowUnauthenticated: true,
		HMACSalt: "ux022-secret-salt-0123456789abcdef", PricingSyncOffline: true,
	}, restartedStore)
	restartedSrv.SetClock(func() time.Time { return now })
	defer restartedSrv.CloseSSE()
	restartedRouter := restartedSrv.Handler()

	var resumeResp struct {
		Status   string            `json:"status"`
		Repriced int64             `json:"repriced"`
		Job      api.RepriceJobDTO `json:"job"`
	}
	res := doReq(t, restartedRouter, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"job_id": partialJob.ID,
	}, &resumeResp)
	if res.Code != http.StatusOK {
		t.Fatalf("resume failed %d: %s", res.Code, res.Body.String())
	}
	if resumeResp.Job.Status != "complete" || resumeResp.Job.UpdatedEvents != 550 || resumeResp.Job.RollupsRebuiltAtMs == nil {
		t.Fatalf("expected completed job with 550 events and rollups_rebuilt_at_ms, got %+v", resumeResp.Job)
	}

	// Verify BOTH summary (reads hourly rollups for complete hours hr1 & hr2!) AND raw events match $2,200.00!
	var sum ux022SummaryResponse
	doReq(t, restartedRouter, http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d", hr1.Add(-time.Hour).UnixMilli(), hr2.Add(2*time.Hour).UnixMilli()), nil, &sum)
	wantMicros := int64(550 * 4_000_000)
	if sum.Overview.APIEquivMicros == nil || *sum.Overview.APIEquivMicros != wantMicros {
		t.Fatalf("F02 violation: summary rollup API equiv = %+v, want %d (550 * $4.00 across hr1+hr2)", sum.Overview.APIEquivMicros, wantMicros)
	}
	var rawSum int64
	_ = store.SQL.QueryRow(`SELECT COALESCE(SUM(api_equiv_micros),0) FROM usage_events WHERE provider_id = 'customprov'`).Scan(&rawSum)
	if rawSum != wantMicros {
		t.Fatalf("raw event sum = %d, want %d", rawSum, wantMicros)
	}
}

// F03: Strict JSON decoding (400), unknown job_id rejection (404), preview_digest binding (409),
// mid-job transactional invoice protection, and fail-closed abort when billing_periods query fails.
func TestUX02_2_F03_StrictRepriceValidationDigestAndMidJobInvoiceProtection(t *testing.T) {
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC)

	store, srv, router, _ := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// 1. Malformed JSON -> HTTP 400
	res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", "{bad-json", nil)
	if res.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on malformed JSON, got %d: %s", res.Code, res.Body.String())
	}

	// Unknown JSON field -> HTTP 400
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{"unknown_field": 123}, nil)
	if res.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on unknown field, got %d", res.Code)
	}

	// 2. Invalid/unknown resume job_id -> HTTP 404 AND zero jobs created!
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"job_id": "reprice-does-not-exist"}, nil)
	if res.Code != http.StatusNotFound {
		t.Fatalf("F03 violation: expected 404 on unknown job_id, got %d: %s", res.Code, res.Body.String())
	}
	var jobCount int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM pricing_reprice_jobs`).Scan(&jobCount)
	if jobCount != 0 {
		t.Fatalf("F03 violation: unknown job_id created %d unintended job row(s)", jobCount)
	}

	// Setup 2 subscriptions (sub-open & sub-midclose), accounts via real HTTP API, and 550 events (500 sub-open in batch 1, 50 sub-midclose in batch 2!)
	for _, sub := range []struct{ id, acct, auth string }{
		{"sub-open", "acct-open", "auth-open"},
		{"sub-midclose", "acct-mid", "auth-mid"},
	} {
		rSub := doReq(t, router, http.MethodPut, "/api/v1/subscriptions/"+sub.id, map[string]any{
			"id": sub.id, "name": sub.id, "provider_id": "anthropic", "plan_name": "Max",
			"billing_mode": "fixed_recurring", "currency": "USD", "monthly_fee_micros": 200_000_000,
			"billing_frequency": "monthly", "billing_anchor_day": 1, "activated_at_ms": jan1.UnixMilli(),
		}, nil)
		if rSub.Code != http.StatusOK {
			t.Fatalf("create sub %s: %d %s", sub.id, rSub.Code, rSub.Body.String())
		}
		rAcct := doReq(t, router, http.MethodPut, "/api/v1/upstream-accounts/"+sub.acct, map[string]any{
			"proxy_instance_id": "px1", "provider_id": "anthropic", "auth_id": sub.auth,
			"account_label": sub.acct, "auth_type": "oauth", "status": "active",
		}, nil)
		if rAcct.Code != http.StatusOK {
			t.Fatalf("create acct %s: %d %s", sub.acct, rAcct.Code, rAcct.Body.String())
		}
		rLnk := doReq(t, router, http.MethodPost, "/api/v1/upstream-accounts/"+sub.acct+"/subscription-link", map[string]any{
			"subscription_id": sub.id, "effective_from_ms": jan1.UnixMilli(),
		}, nil)
		if rLnk.Code != http.StatusOK {
			t.Fatalf("link acct %s: %d %s", sub.acct, rLnk.Code, rLnk.Body.String())
		}
	}

	allEv := make([]api.IngestUsageEvent, 0, 550)
	for i := 0; i < 500; i++ {
		allEv = append(allEv, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("open-%03d", i),
			RequestedAtMs: jan10.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", AuthID: "auth-open",
			ExecutedModel: "f03-model", InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for i := 0; i < 50; i++ {
		allEv = append(allEv, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("mid-%03d", i),
			RequestedAtMs: jan10.Add(time.Duration(500+i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", AuthID: "auth-mid",
			ExecutedModel: "f03-model", InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for start := 0; start < len(allEv); start += 200 {
		end := start + 200
		if end > len(allEv) {
			end = len(allEv)
		}
		doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			ProxyInstanceID: "px1", CollectionSource: "native_plugin", Events: allEv[start:end],
		}, nil)
	}

	// Add override $3.00 / 1M
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-f03-v1", map[string]any{
		"provider_id": "anthropic", "model_id": "f03-model", "currency": "USD",
		"input_micros_per_1m": 3_000_000, "output_micros_per_1m": 6_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)

	// 3. Preview -> obtain preview_digest -> mutate pricing -> confirm with stale digest MUST fail 409!
	var prev api.RepricePreviewResponse
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "f03-model",
	}, &prev)
	if res.Code != http.StatusOK || prev.PreviewDigest == "" {
		t.Fatalf("expected preview with digest, got %d %s", res.Code, res.Body.String())
	}
	// Mutate schedule (new override $5.00 effective Jan 2) -> invalidates preview_digest!
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-f03-v2", map[string]any{
		"provider_id": "anthropic", "model_id": "f03-model", "currency": "USD",
		"input_micros_per_1m": 5_000_000, "output_micros_per_1m": 10_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.Add(24 * time.Hour).UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "f03-model", "preview_digest": prev.PreviewDigest,
	}, nil)
	if res.Code != http.StatusConflict {
		t.Fatalf("F03 violation: stale preview_digest should return 409 Conflict, got %d: %s", res.Code, res.Body.String())
	}

	// 4. Fresh preview -> execute batch 1 (500 sub-open events) -> confirm invoice for sub-midclose mid-job -> resume batch 2!
	var prev2 api.RepricePreviewResponse
	doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "f03-model",
	}, &prev2)

	job1, err := srv.ExecuteResumableReprice(context.Background(), api.RepriceRequestDTO{
		ProviderID:    "anthropic",
		ModelID:       "f03-model",
		PreviewDigest: prev2.PreviewDigest,
		MaxEventID:    &prev2.MaxEventID,
		MaxBatches:    1,
	})
	if err != nil || job1.Status != "in_progress" || job1.UpdatedEvents != 500 {
		t.Fatalf("expected 500 events updated in batch 1, got job=%+v err=%v", job1, err)
	}

	// Mid-job: operator confirms January invoice for sub-midclose!
	resBP := doReq(t, router, http.MethodPut, "/api/v1/billing-periods/bp-mid-jan", map[string]any{
		"id": "bp-mid-jan", "subscription_id": "sub-midclose",
		"period_start_ms": jan1.UnixMilli(), "period_end_ms": feb1.UnixMilli(),
		"status": "closed", "currency": "USD", "base_fee_micros": 200_000_000,
		"confirmed_total_micros": 200_000_000,
	}, nil)
	if resBP.Code != http.StatusOK {
		t.Fatalf("create closed billing period failed: %d %s", resBP.Code, resBP.Body.String())
	}

	// Resume batch 2 -> sub-midclose events MUST be protected & skipped!
	var res2 struct {
		Job api.RepriceJobDTO `json:"job"`
	}
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"job_id": job1.ID}, &res2)
	if res.Code != http.StatusOK {
		t.Fatalf("resume batch 2 failed: %d %s", res.Code, res.Body.String())
	}
	if res2.Job.UpdatedEvents != 500 || res2.Job.ExcludedClosedEvents != 50 {
		t.Fatalf("F03 violation: mid-job confirmed invoice must protect 50 sub-midclose events; got updated=%d excluded=%d",
			res2.Job.UpdatedEvents, res2.Job.ExcludedClosedEvents)
	}
	var midPriced int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE subscription_id = 'sub-midclose' AND pricing_status = 'priced'`).Scan(&midPriced)
	if midPriced != 0 {
		t.Fatalf("F03 violation: %d protected sub-midclose events were mutated!", midPriced)
	}

	// 5. Fail-closed test: if billing_periods cannot be read, repricing MUST abort (HTTP 500), never silently proceed!
	brokenStore, _, brokenRouter, _ := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")
	_, _ = brokenStore.SQL.Exec(`DROP TABLE subscription_charges`)
	_, _ = brokenStore.SQL.Exec(`DROP TABLE billing_periods`)
	resPrev := doReq(t, brokenRouter, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{}, nil)
	if resPrev.Code != http.StatusInternalServerError {
		t.Fatalf("F03 violation: preview must abort (500) when billing_periods fails, got %d", resPrev.Code)
	}
	resExec := doReq(t, brokenRouter, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"preview_digest": "any-digest",
		"max_event_id":   0,
	}, nil)
	if resExec.Code != http.StatusInternalServerError {
		t.Fatalf("F03 violation: reprice must abort (500) when billing_periods fails, got %d", resExec.Code)
	}
}

// F04: A valid historical API price at ingestion remains valid weeks later (never decays into stale
// simply because wall-clock time passed), whereas an event ingested against a stale quote IS flagged.
func TestUX02_2_F04_HistoricalPricesStayValidAfterTimePasses(t *testing.T) {
	jan1 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	feb1 := time.Date(2026, 2, 1, 12, 0, 0, 0, time.UTC)

	modelsDev := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"anthropic": {
				"id": "anthropic",
				"models": {
					"claude-sonnet-4-5": {
						"id": "claude-sonnet-4-5",
						"cost": {"input": 3.0, "output": 15.0, "cache_read": 0.3, "cache_write": 3.75}
					}
				}
			}
		}`))
	}))
	defer modelsDev.Close()

	now := jan1
	_, srv, router, _ := newUX022SQLiteServer(t, func() time.Time { return now }, modelsDev.URL, "")

	// Sync on Jan 1 (quote validated_at = Jan 1)
	if _, err := srv.PricingSyncer().SyncNow(context.Background(), "manual"); err != nil {
		t.Fatalf("sync jan1: %v", err)
	}

	// Record healthy heartbeat on Jan 1
	doReq(t, router, http.MethodPost, "/api/v1/ingest/heartbeat", map[string]any{
		"proxy_instance_id": "px1", "collector_kind": "native_plugin", "status": "healthy",
		"events_received": 1, "events_accepted": 1, "events_persisted": 1,
	}, nil)

	// Ingest event on Jan 1 while quote is fresh (age = 0h < 48h)
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "ev-jan1-fresh",
			RequestedAtMs: jan1.Add(time.Minute).UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "claude-sonnet-4-5",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		}},
	}, nil)

	// Advance clock 31 days to Feb 1! Query Jan 1–Jan 2 summary: event MUST NOT be stale!
	now = feb1
	var sum ux022SummaryResponse
	doReq(t, router, http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d",
		jan1.Add(-time.Hour).UnixMilli(), jan1.Add(24*time.Hour).UnixMilli()), nil, &sum)
	if sum.Overview.StaleQuoteRequests != 0 {
		t.Fatalf("F04 violation: Jan 1 event priced with fresh Jan 1 quote became stale 31 days later (stale_quote_requests=%d)", sum.Overview.StaleQuoteRequests)
	}

	// Now ingest an event on Jan 10 (9 days after Jan 1 sync -> quote WAS stale at ingestion!)
	now = jan10
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "ev-jan10-stale-at-ingest",
			RequestedAtMs: jan10.UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "claude-sonnet-4-5",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		}},
	}, nil)

	now = feb1
	var sumJan10 ux022SummaryResponse
	doReq(t, router, http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d",
		jan10.Add(-time.Hour).UnixMilli(), jan10.Add(2*time.Hour).UnixMilli()), nil, &sumJan10)
	if sumJan10.Overview.StaleQuoteRequests != 1 {
		t.Fatalf("expected Jan 10 event ingested against 9-day-old quote to be flagged stale, got %d", sumJan10.Overview.StaleQuoteRequests)
	}
}

// F05: Missing cache_read pricing must NOT silently price cached input tokens as free ($0);
// explicit free cache_read ("0") MUST price cached reads cleanly at $0.
func TestUX02_2_F05_MissingCacheReadPricingProtection(t *testing.T) {
	mdBody := []byte(`{
		"anthropic": {
			"id": "anthropic",
			"models": {
				"model-no-cache-read": {"id": "model-no-cache-read", "cost": {"input": 3.0, "output": 15.0}},
				"model-free-cache-read": {"id": "model-free-cache-read", "cost": {"input": 3.0, "output": 15.0, "cache_read": 0}}
			}
		}
	}`)
	mdRes, err := pricing.ParseModelsDev(mdBody, nil)
	if err != nil {
		t.Fatalf("ParseModelsDev: %v", err)
	}
	byModel := map[string]pricing.StagedQuote{}
	for _, q := range mdRes.Quotes {
		byModel[q.LocalModelID] = q
	}
	if byModel["model-no-cache-read"].CacheReadSupported {
		t.Fatalf("F05 violation: missing models.dev cache_read marked CacheReadSupported=true")
	}
	if !byModel["model-free-cache-read"].CacheReadSupported {
		t.Fatalf("F05 violation: explicit models.dev cache_read=0 marked CacheReadSupported=false")
	}

	orBody := []byte(`{"data":[
		{"id":"acme/no-cache","pricing":{"prompt":"0.000003","completion":"0.000015"}},
		{"id":"acme/free-cache","pricing":{"prompt":"0.000003","completion":"0.000015","input_cache_read":"0"}}
	]}`)
	orRes, err := pricing.ParseOpenRouter(orBody, map[string]struct{}{
		"acme\x00no-cache":   {},
		"acme\x00free-cache": {},
	})
	if err != nil {
		t.Fatalf("ParseOpenRouter: %v", err)
	}
	orByModel := map[string]pricing.StagedQuote{}
	for _, q := range orRes.Quotes {
		orByModel[q.LocalModelID] = q
	}
	qNoCache, okNo := orByModel["acme/no-cache"]
	qFreeCache, okFree := orByModel["acme/free-cache"]
	if !okNo || !okFree {
		t.Fatalf("expected both OpenRouter quotes parsed, got keys=%v", orByModel)
	}
	if qNoCache.CacheReadSupported {
		t.Fatalf("F05 violation: missing OpenRouter input_cache_read marked CacheReadSupported=true")
	}
	if !qFreeCache.CacheReadSupported {
		t.Fatalf("F05 violation: explicit OpenRouter input_cache_read='0' marked CacheReadSupported=false")
	}

	bWithCache := engine.CanonicalTokenBreakdown{
		Quality: engine.TokenQualityComplete, TotalTokens: 1_500_000,
		InputUncachedTokens: 1_000_000, CacheReadTokens: 500_000,
	}
	bNoCache := engine.CanonicalTokenBreakdown{
		Quality: engine.TokenQualityComplete, TotalTokens: 1_000_000,
		InputUncachedTokens: 1_000_000, CacheReadTokens: 0,
	}
	noCacheSched := &engine.PricingSchedule{
		ID: "s-no-cr", Currency: "USD", InputMicrosPer1M: 3_000_000, OutputMicrosPer1M: 15_000_000,
		CacheReadSupported: false, CacheReadMicrosPer1M: 0,
	}
	freeCacheSched := &engine.PricingSchedule{
		ID: "s-free-cr", Currency: "USD", InputMicrosPer1M: 3_000_000, OutputMicrosPer1M: 15_000_000,
		CacheReadSupported: true, CacheReadMicrosPer1M: 0,
	}

	r1 := engine.PriceEvent(bWithCache, noCacheSched, false)
	if r1.Status != engine.PricingStatusPartialUnsupported || r1.Micros != nil || r1.UnsupportedReason != "missing_cache_read_rate" {
		t.Fatalf("F05 violation: expected partial_unsupported (nil micros) for missing cache_read rate, got %+v", r1)
	}
	r2 := engine.PriceEvent(bWithCache, freeCacheSched, false)
	if r2.Status != engine.PricingStatusPriced || r2.Micros == nil || *r2.Micros != 3_000_000 {
		t.Fatalf("expected explicit free cache_read to price cleanly at $3.00, got %+v", r2)
	}
	r3 := engine.PriceEvent(bNoCache, noCacheSched, false)
	if r3.Status != engine.PricingStatusPriced || r3.Micros == nil || *r3.Micros != 3_000_000 {
		t.Fatalf("expected 0 cache-read tokens to price cleanly even without cache_read rate, got %+v", r3)
	}
}

// F06: Feed ETag and last_success_at MUST commit atomically with published schedules;
// if publication fails, ETag rolls back so the next sync does not receive a stale 304 Not Modified.
func TestUX02_2_F06_AtomicCataloguePublicationAndFeedMetadataRollback(t *testing.T) {
	var feedVersion atomic.Int32
	feedVersion.Store(1)
	var lastIfNoneMatch atomic.Value
	lastIfNoneMatch.Store("")

	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		inm := r.Header.Get("If-None-Match")
		lastIfNoneMatch.Store(inm)
		v := feedVersion.Load()
		etag := fmt.Sprintf(`"v%d"`, v)
		if inm == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", "application/json")
		price := 3.0
		if v == 2 {
			price = 2.25
		}
		_, _ = fmt.Fprintf(w, `{
			"anthropic": {
				"id": "anthropic",
				"models": {
					"claude-sonnet-4-5": {"id":"claude-sonnet-4-5","cost":{"input":%.2f,"output":15.0,"cache_read":0.3}}
				}
			}
		}`, price)
	}))
	defer primarySrv.Close()

	now := time.Date(2026, 2, 1, 10, 0, 0, 0, time.UTC)
	store, srv, _, _ := newUX022SQLiteServer(t, func() time.Time { return now }, primarySrv.URL, "")

	// 1. Initial sync commits v1 + ETag "v1"
	run1, err := srv.PricingSyncer().SyncNow(context.Background(), "manual")
	if err != nil || run1.PrimaryStatus != "ok" {
		t.Fatalf("sync 1 failed: %+v err=%v", run1, err)
	}
	var etag1 string
	var suc1 int64
	_ = store.SQL.QueryRow(`SELECT etag, last_success_at FROM pricing_feed_state WHERE feed_id = 'models_dev'`).Scan(&etag1, &suc1)
	if etag1 != `"v1"` || suc1 != now.UnixMilli() {
		t.Fatalf("expected ETag v1 and last_success_at=%d, got etag=%q suc=%d", now.UnixMilli(), etag1, suc1)
	}

	// 2. Simulate publication failure during v2 sync using a DB trigger
	_, err = store.SQL.Exec(`
		CREATE TRIGGER ux022_fail_publish BEFORE INSERT ON pricing_schedules
		BEGIN SELECT RAISE(ABORT, 'simulated publish failure'); END;
	`)
	if err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	feedVersion.Store(2)
	now = now.Add(time.Hour)
	run2, err := srv.PricingSyncer().SyncNow(context.Background(), "manual")
	if err != nil {
		t.Fatalf("sync 2 returned unexpected error: %v", err)
	}
	if run2.PrimaryStatus != "error" {
		t.Fatalf("expected primary_status=error on publication failure, got %q", run2.PrimaryStatus)
	}

	// Verify ETag and last_success_at rolled back to v1!
	var etagAfterFail string
	var sucAfterFail int64
	_ = store.SQL.QueryRow(`SELECT etag, last_success_at FROM pricing_feed_state WHERE feed_id = 'models_dev'`).Scan(&etagAfterFail, &sucAfterFail)
	if etagAfterFail != `"v1"` || sucAfterFail != suc1 {
		t.Fatalf("F06 violation: failed publication mutated feed metadata! etag=%q (want \"v1\") suc=%d (want %d)", etagAfterFail, sucAfterFail, suc1)
	}

	// 3. Remove trigger -> next sync MUST send If-None-Match: "v1" (NOT "v2"!) and publish $2.25 cleanly!
	_, _ = store.SQL.Exec(`DROP TRIGGER ux022_fail_publish`)
	now = now.Add(time.Hour)
	run3, err := srv.PricingSyncer().SyncNow(context.Background(), "manual")
	if err != nil || run3.PrimaryStatus != "ok" {
		t.Fatalf("sync 3 recovery failed: %+v err=%v", run3, err)
	}
	if gotINM := lastIfNoneMatch.Load().(string); gotINM != `"v1"` {
		t.Fatalf("F06 violation: expected If-None-Match \"v1\" after rollback, got %q", gotINM)
	}
	var activePrice int64
	_ = store.SQL.QueryRow(`SELECT input_micros_per_1m FROM pricing_schedules WHERE provider_id='anthropic' AND model_id='claude-sonnet-4-5' AND pricing_source='models_dev' AND effective_to IS NULL`).Scan(&activePrice)
	if activePrice != 2_250_000 {
		t.Fatalf("expected recovered active price $2.25, got %d", activePrice)
	}
}

// F07: Historical windows with zero recorded collector heartbeats MUST return unknown
// rather than inheriting today's healthy collector status.
func TestUX02_2_F07_HistoricalCollectionCompletenessUnknownWithoutHeartbeats(t *testing.T) {
	lastMonthStart := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	lastMonthEvent := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
	lastMonthEnd := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	today := time.Date(2026, 2, 20, 12, 0, 0, 0, time.UTC)

	_, _, router, _ := newUX022SQLiteServer(t, func() time.Time { return today }, "", "")

	// Record a completely healthy collector heartbeat TODAY
	doReq(t, router, http.MethodPost, "/api/v1/ingest/heartbeat", map[string]any{
		"proxy_instance_id": "px1", "collector_kind": "native_plugin", "status": "healthy",
		"events_received": 10, "events_accepted": 10, "events_persisted": 10, "events_dropped": 0,
	}, nil)

	// Ingest an event from last month (zero heartbeats exist in January!)
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "hist-jan-15",
			RequestedAtMs: lastMonthEvent.UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "claude-sonnet-4-5",
			InputTokens: 100_000, TotalTokens: 100_000,
		}},
	}, nil)

	var sum ux022SummaryResponse
	doReq(t, router, http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d",
		lastMonthStart.UnixMilli(), lastMonthEnd.UnixMilli()), nil, &sum)

	if sum.Overview.CollectionHistoryComplete {
		t.Fatalf("F07 violation: historical window with 0 heartbeats reported collection_history_complete=true")
	}
	if sum.Overview.CollectionHistoryStatus != "unknown" {
		t.Fatalf("F07 violation: expected collection_history_status='unknown', got %q", sum.Overview.CollectionHistoryStatus)
	}
	if sum.Overview.FinancialReportingStatus != "unknown" {
		t.Fatalf("F07 violation: expected financial_reporting_status='unknown' for unverified historical window, got %q", sum.Overview.FinancialReportingStatus)
	}
	if sum.Overview.LatestCollectorStatus != "complete" {
		t.Fatalf("expected latest_collector_status='complete' (today's collector), got %q", sum.Overview.LatestCollectorStatus)
	}
}

// F08: Real PostgreSQL full integration qualification suite.
// Executed when ANALYTICS_TEST_PG_DSN is provided (e.g. against a local postgres:16-alpine container).
// Skips cleanly in default SQLite-only push CI so CI stays fast and economical.
func TestUX02_2_PostgresFullQualification(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("ANALYTICS_TEST_PG_DSN"))
	if dsn == "" {
		t.Skip("ANALYTICS_TEST_PG_DSN not set; skipping real PostgreSQL qualification suite")
	}

	rawDB, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("pgx open: %v", err)
	}
	if _, err := rawDB.Exec(`DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;`); err != nil {
		_ = rawDB.Close()
		t.Fatalf("reset postgres schema: %v", err)
	}
	_ = rawDB.Close()

	var primaryHits atomic.Int32
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryHits.Add(1)
		time.Sleep(150 * time.Millisecond)
		w.Header().Set("ETag", `"pg-v1"`)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"anthropic": {
				"id": "anthropic",
				"models": {
					"claude-sonnet-4-5": {"id":"claude-sonnet-4-5","cost":{"input":3.0,"output":15.0,"cache_read":0.3,"cache_write":3.75}}
				}
			}
		}`))
	}))
	defer primarySrv.Close()

	store, err := db.Open(context.Background(), "postgres", dsn)
	if err != nil {
		t.Fatalf("db.Open postgres (migrations 0001..0005): %v", err)
	}
	defer store.Close()

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	jan10Hr2 := time.Date(2026, 1, 10, 11, 0, 0, 0, time.UTC)
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)

	now := jan10
	cfg := config.Config{
		DBDriver: "postgres", DBDSN: dsn, AllowUnauthenticated: true,
		HMACSalt: "pg-qual-secret-0123456789abcdef",
		PricingPrimaryURL: primarySrv.URL, PricingSyncInterval: 24 * time.Hour, PricingStaleAfter: 48 * time.Hour,
	}
	srv := api.NewServer(cfg, store)
	srv.SetClock(func() time.Time { return now })
	defer srv.CloseSSE()
	router := srv.Handler()

	// 1. Concurrent sync lease on PostgreSQL (2 independent Server instances sharing the same PG database!)
	store2, err := db.Open(context.Background(), "postgres", dsn)
	if err != nil {
		t.Fatalf("second pg connection: %v", err)
	}
	defer store2.Close()
	srv2 := api.NewServer(cfg, store2)
	srv2.SetClock(func() time.Time { return now })
	defer srv2.CloseSSE()

	var wg sync.WaitGroup
	var err1, err2 error
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err1 = srv.PricingSyncer().SyncNow(context.Background(), "manual")
	}()
	go func() {
		defer wg.Done()
		time.Sleep(25 * time.Millisecond)
		_, err2 = srv2.PricingSyncer().SyncNow(context.Background(), "manual")
	}()
	wg.Wait()
	if (err1 == nil && err2 == nil) || (err1 != nil && err2 != nil) {
		t.Fatalf("PG concurrent lease failed: expected exactly 1 winner and 1 ErrSyncAlreadyRunning, got err1=%v err2=%v", err1, err2)
	}
	if primaryHits.Load() != 1 {
		t.Fatalf("expected exactly 1 upstream fetch under PG lease, got %d", primaryHits.Load())
	}

	// 2. Immutable manual pricing versions on PostgreSQL (F01)
	var v1, v2 struct {
		ID      string `json:"id"`
		Version int    `json:"version"`
	}
	doReq(t, router, http.MethodPut, "/api/v1/pricing/pg-override-m1", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-reprice-model",
		"currency": "USD", "input_micros_per_1m": 3_000_000, "output_micros_per_1m": 15_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, &v1)
	doReq(t, router, http.MethodPut, "/api/v1/pricing/pg-override-m1", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-reprice-model",
		"currency": "USD", "input_micros_per_1m": 2_500_000, "output_micros_per_1m": 12_000_000,
		"cache_read_supported": true, "effective_from_ms": feb1.UnixMilli(), "pricing_source": "custom_override",
	}, &v2)
	if v1.ID == v2.ID || v2.Version != 2 {
		t.Fatalf("PG F01 failed: v1=%+v v2=%+v", v1, v2)
	}

	// 3. Subscription, accounts, client identities, and 550 events (300 in hr1 + 250 in hr2, including 205 identical-timestamp events for cursor pagination!)
	if r := doReq(t, router, http.MethodPut, "/api/v1/subscriptions/pg-sub-1", map[string]any{
		"id": "pg-sub-1", "name": "PG Claude Max", "provider_id": "anthropic", "plan_name": "Max",
		"billing_mode": "fixed_recurring", "currency": "USD", "monthly_fee_micros": 200_000_000,
		"billing_frequency": "monthly", "billing_anchor_day": 1, "activated_at_ms": jan1.UnixMilli(),
	}, nil); r.Code != http.StatusOK {
		t.Fatalf("pg create sub: %d %s", r.Code, r.Body.String())
	}
	if r := doReq(t, router, http.MethodPut, "/api/v1/upstream-accounts/pg-acct-1", map[string]any{
		"proxy_instance_id": "px-pg", "provider_id": "anthropic", "auth_id": "auth-pg-1",
		"account_label": "pg-seat-1", "auth_type": "oauth", "status": "active",
	}, nil); r.Code != http.StatusOK {
		t.Fatalf("pg create acct: %d %s", r.Code, r.Body.String())
	}
	if r := doReq(t, router, http.MethodPost, "/api/v1/upstream-accounts/pg-acct-1/subscription-link", map[string]any{
		"subscription_id": "pg-sub-1", "effective_from_ms": jan1.UnixMilli(),
	}, nil); r.Code != http.StatusOK {
		t.Fatalf("pg link acct: %d %s", r.Code, r.Body.String())
	}
	h1 := engine.HMACKeyHash(cfg.HMACSalt, "pg-cc-key")
	h2 := engine.HMACKeyHash(cfg.HMACSalt, "pg-oc-key")
	doReq(t, router, http.MethodPut, "/api/v1/client-identities/pg-ci-1", map[string]any{
		"id": "pg-ci-1", "identity_group_id": "g1", "client_key_hash": h1,
		"key_label": "cc", "harness_id": "claude-code", "project_id": "proj-pg", "status": "active",
	}, nil)
	doReq(t, router, http.MethodPut, "/api/v1/client-identities/pg-ci-2", map[string]any{
		"id": "pg-ci-2", "identity_group_id": "g2", "client_key_hash": h2,
		"key_label": "oc", "harness_id": "opencode", "project_id": "proj-pg", "status": "active",
	}, nil)

	// Heartbeat inside January window
	doReq(t, router, http.MethodPost, "/api/v1/ingest/heartbeat", map[string]any{
		"proxy_instance_id": "px-pg", "collector_kind": "native_plugin", "status": "healthy",
		"events_received": 550, "events_accepted": 550, "events_persisted": 550,
	}, nil)

	// Ingest 550 events (initially unpriced model "pg-unpriced-reprice") — first 205 share identical timestamp for pagination!
	evBatch := make([]api.IngestUsageEvent, 0, 550)
	for i := 0; i < 300; i++ {
		ts := jan10.UnixMilli()
		if i >= 205 {
			ts = jan10.Add(time.Duration(i) * time.Second).UnixMilli()
		}
		evBatch = append(evBatch, api.IngestUsageEvent{
			ProxyInstanceID: "px-pg", RequestID: fmt.Sprintf("pg-hr1-%03d", i),
			RequestedAtMs: ts, ProviderID: "anthropic", AuthID: "auth-pg-1",
			ClientKeyHash: h1, ExecutedModel: "pg-unpriced-reprice",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for i := 0; i < 250; i++ {
		evBatch = append(evBatch, api.IngestUsageEvent{
			ProxyInstanceID: "px-pg", RequestID: fmt.Sprintf("pg-hr2-%03d", i),
			RequestedAtMs: jan10Hr2.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", AuthID: "auth-pg-1",
			ClientKeyHash: h2, ExecutedModel: "pg-unpriced-reprice",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for start := 0; start < len(evBatch); start += 200 {
		end := start + 200
		if end > len(evBatch) {
			end = len(evBatch)
		}
		doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			ProxyInstanceID: "px-pg", CollectionSource: "native_plugin", Events: evBatch[start:end],
		}, nil)
	}

	// 4. Add override ($4/1M), run interrupted crash-recovery repricing across restart on PostgreSQL (F02 + F03)!
	doReq(t, router, http.MethodPut, "/api/v1/pricing/pg-unpriced-ov", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-unpriced-reprice", "currency": "USD",
		"input_micros_per_1m": 4_000_000, "output_micros_per_1m": 8_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	var pgPrev api.RepricePreviewResponse
	doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-unpriced-reprice",
	}, &pgPrev)
	if pgPrev.AffectedEvents != 550 || pgPrev.PreviewDigest == "" {
		t.Fatalf("PG preview unexpected: %+v", pgPrev)
	}

	partJob, err := srv.ExecuteResumableReprice(context.Background(), api.RepriceRequestDTO{
		ProviderID: "anthropic", ModelID: "pg-unpriced-reprice",
		PreviewDigest: pgPrev.PreviewDigest, MaxEventID: &pgPrev.MaxEventID, MaxBatches: 1,
	})
	if err != nil || partJob.Status != "in_progress" || partJob.UpdatedEvents != 500 {
		t.Fatalf("PG batch 1 failed: job=%+v err=%v", partJob, err)
	}

	// Resume from second Server instance (zero shared in-memory state!)
	now = time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
	srv2.SetClock(func() time.Time { return now })
	var pgResumed struct{ Job api.RepriceJobDTO `json:"job"` }
	res := doReq(t, srv2.Handler(), http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"job_id": partJob.ID}, &pgResumed)
	if res.Code != http.StatusOK || pgResumed.Job.Status != "complete" || pgResumed.Job.UpdatedEvents != 550 {
		t.Fatalf("PG crash-recovery resume failed: code=%d body=%s", res.Code, res.Body.String())
	}

	// 5. Verify Financial Summary & Matrix Reconciliation on PostgreSQL (both fleet and harness-filtered!)
	var fleetSum, scopedSum ux022SummaryResponse
	doReq(t, srv2.Handler(), http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d", jan1.UnixMilli(), feb1.UnixMilli()), nil, &fleetSum)
	wantAPI := int64(550 * 4_000_000)
	if fleetSum.Overview.APIEquivMicros == nil || *fleetSum.Overview.APIEquivMicros != wantAPI {
		t.Fatalf("PG summary API equiv = %+v, want %d", fleetSum.Overview.APIEquivMicros, wantAPI)
	}
	if !fleetSum.Reconciliation.Reconciled || fleetSum.Reconciliation.ResidualMicros == nil || *fleetSum.Reconciliation.ResidualMicros != 0 {
		t.Fatalf("PG fleet reconciliation failed: %+v", fleetSum.Reconciliation)
	}

	doReq(t, srv2.Handler(), http.MethodGet, fmt.Sprintf("/api/v1/summary?start_ms=%d&end_ms=%d&harness_id=claude-code", jan1.UnixMilli(), feb1.UnixMilli()), nil, &scopedSum)
	if !scopedSum.Reconciliation.Reconciled || scopedSum.Reconciliation.ScopedResidualMicros == nil || *scopedSum.Reconciliation.ScopedResidualMicros != 0 {
		t.Fatalf("PG scoped reconciliation failed: %+v", scopedSum.Reconciliation)
	}
	if len(scopedSum.Subscriptions) != 1 || scopedSum.Subscriptions[0].UnallocatedMicros != 0 {
		t.Fatalf("PG scoped subscription invariant failed: %+v", scopedSum.Subscriptions)
	}

	// 6. Keyset cursor pagination across all 550 events (including 205 identical-timestamp events) on PostgreSQL!
	seen := map[string]bool{}
	cursor := ""
	for page := 0; page < 20; page++ {
		url := fmt.Sprintf("/api/v1/requests?start_ms=%d&end_ms=%d&limit=100", jan1.UnixMilli(), feb1.UnixMilli())
		if cursor != "" {
			url += "&cursor=" + cursor
		}
		var pResp struct {
			Events []struct {
				RequestID string `json:"request_id"`
			} `json:"events"`
			NextCursor string `json:"next_cursor"`
			HasMore    bool   `json:"has_more"`
		}
		doReq(t, srv2.Handler(), http.MethodGet, url, nil, &pResp)
		for _, it := range pResp.Events {
			if seen[it.RequestID] {
				t.Fatalf("PG cursor pagination duplicate request_id %q", it.RequestID)
			}
			seen[it.RequestID] = true
		}
		if !pResp.HasMore {
			break
		}
		cursor = pResp.NextCursor
	}
	if len(seen) != 550 {
		t.Fatalf("PG cursor pagination returned %d unique events, want 550", len(seen))
	}
}
