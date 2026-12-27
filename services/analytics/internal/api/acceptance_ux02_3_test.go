package api_test

import (
	"context"
	"database/sql"
	"errors"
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
	"github.com/cliproxyapi-finops/analytics/internal/pricing"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// RC01: Mandatory repricing preview confirmation, rejection of empty/unsigned execution requests,
// and bounded event population via persisted max_event_id (excluding subsequently ingested events).
func TestUX02_3_RC01_MandatoryRepricePreviewAndBoundedPopulation(t *testing.T) {
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	now := time.Date(2026, 1, 12, 12, 0, 0, 0, time.UTC)

	store, _, router, _ := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// 1. Empty body, empty JSON object, and missing preview_digest MUST all be rejected with HTTP 400!
	if res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", "", nil); res.Code != http.StatusBadRequest {
		t.Fatalf("RC01 violation: empty request body expected 400, got %d: %s", res.Code, res.Body.String())
	}
	if res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{}, nil); res.Code != http.StatusBadRequest {
		t.Fatalf("RC01 violation: empty JSON object expected 400, got %d: %s", res.Code, res.Body.String())
	}
	if res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model",
	}, nil); res.Code != http.StatusBadRequest {
		t.Fatalf("RC01 violation: missing preview_digest expected 400, got %d: %s", res.Code, res.Body.String())
	}
	var jobCount int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM pricing_reprice_jobs`).Scan(&jobCount)
	if jobCount != 0 {
		t.Fatalf("RC01 violation: rejected requests created %d job(s)", jobCount)
	}

	// 2. Ingest 5 initial unpriced events
	var initEvs []api.IngestUsageEvent
	for i := 0; i < 5; i++ {
		initEvs = append(initEvs, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("rc01-init-%d", i),
			RequestedAtMs: jan10.Add(time.Duration(i) * time.Minute).UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "rc01-model",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin", Events: initEvs,
	}, nil)

	// Add override $3.00/M effective before Jan 10
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-rc01-v1", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model", "currency": "USD",
		"input_micros_per_1m": 3_000_000, "output_micros_per_1m": 15_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)

	// Preview binds digest + max_event_id to these exact 5 events
	var prev api.RepricePreviewResponse
	res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model",
	}, &prev)
	if res.Code != http.StatusOK || prev.PreviewDigest == "" || prev.MaxEventID != 5 || prev.ScannedEvents != 5 || prev.AffectedEvents != 5 {
		t.Fatalf("unexpected preview: code=%d prev=%+v", res.Code, prev)
	}

	// 3. Ingest 3 MORE events AFTER preview (IDs 6, 7, 8)
	// First insert them using an unpriced model? No — same model! Wait: at ingest they would price at $3.00 now,
	// so to verify repricing does NOT touch them (sets pricing_restated_at = NULL), inspect pricing_restated_at
	// AND test with a different older event whose rate changed!
	// Better: mutate those 3 newly ingested events? Even cleaner: insert 3 new events at a timestamp BEFORE the override
	// or check pricing_restated_at + api_equiv_micros after changing rate!
	// Here let's insert 3 new events with pricing_status='unpriced_model' via raw DB or ingest with AllowCurrentEstimate=false:
	// Wait: if the override is effective Jan 1, newly ingested Jan 10 events get priced at ingest, which STILL proves
	// they have pricing_restated_at IS NULL. Even better: ingest 3 events at Dec 31 (before Jan 1 effective_from) so
	// they are unpriced_model, OR keep override effective Jan 1 and ingest 3 events at Jan 10 + verify pricing_restated_at IS NULL
	// AND if we use a separate override effective Jan 1 with price $5.00? Wait: we must NOT change pricing schedules
	// after preview or preview_digest invalidates!
	// So ingesting 3 events at Jan 10 (priced at $3.00 at ingest, pricing_restated_at IS NULL) +
	// checking: (a) omitting max_event_id fails 409 because population changed, (b) passing tampered max_event_id=8 fails 409,
	// (c) passing preview's max_event_id=5 succeeds, updates ONLY events 1..5, persists job.MaxEventID=5, and NEVER touches IDs 6..8!
	var laterEvs []api.IngestUsageEvent
	for i := 0; i < 3; i++ {
		laterEvs = append(laterEvs, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("rc01-later-%d", i),
			RequestedAtMs: jan10.Add(time.Duration(10+i) * time.Minute).UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "rc01-model",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin", Events: laterEvs,
	}, nil)
	// Also force the 3 post-preview events to unpriced_model so if repricing ever scanned id > 5, it WOULD mutate them!
	if _, err := store.SQL.Exec(`UPDATE usage_events SET pricing_status='unpriced_model', api_equiv_micros=NULL WHERE id > 5`); err != nil {
		t.Fatalf("prep post-preview events: %v", err)
	}

	// (a) Omitting max_event_id when new events arrived -> 409 Conflict (cannot silently absorb new events!)
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model",
		"preview_digest": prev.PreviewDigest,
	}, nil)
	if res.Code != http.StatusConflict {
		t.Fatalf("RC01 violation: unbounded reprice after new events expected 409, got %d: %s", res.Code, res.Body.String())
	}

	// (b) Tampering max_event_id=8 with digest from max_event_id=5 -> 409 Conflict!
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model",
		"preview_digest": prev.PreviewDigest, "max_event_id": 8,
	}, nil)
	if res.Code != http.StatusConflict {
		t.Fatalf("RC01 violation: tampered max_event_id expected 409, got %d: %s", res.Code, res.Body.String())
	}

	// (c) Confirmed preview_digest + max_event_id=5 -> 200 OK, strictly updates IDs 1..5 and excludes IDs 6..8!
	var execResp struct {
		Repriced int64             `json:"repriced"`
		Job      api.RepriceJobDTO `json:"job"`
	}
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "rc01-model",
		"preview_digest": prev.PreviewDigest, "max_event_id": prev.MaxEventID,
	}, &execResp)
	if res.Code != http.StatusOK {
		t.Fatalf("RC01 bounded execute failed: %d %s", res.Code, res.Body.String())
	}
	if execResp.Repriced != 5 || execResp.Job.MaxEventID != 5 || execResp.Job.LastEventID != 5 {
		t.Fatalf("expected 5 repriced bounded to max_event_id=5, got %+v", execResp)
	}
	var postPreviewTouched int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE id > 5 AND (pricing_status != 'unpriced_model' OR pricing_restated_at IS NOT NULL)`).Scan(&postPreviewTouched)
	if postPreviewTouched != 0 {
		t.Fatalf("RC01 violation: %d subsequently ingested event(s) were mutated by bounded repricing job!", postPreviewTouched)
	}
}

// RC02: Resumed repricing uses its immutable persisted pricing snapshot across restarts even when
// a retrospective pricing override changes rates mid-job, while still revalidating newly closed invoices.
func TestUX02_3_RC02_ResumedRepriceUsesImmutablePricingSnapshot(t *testing.T) {
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)

	store, srv, router, dbPath := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// Create 2 subscriptions: sub-open (950 events across batch 1 & 2) + sub-lateclose (50 events in batch 2)
	for _, sub := range []struct{ id, acct, auth string }{
		{"sub-rc02-open", "acct-rc02-open", "auth-rc02-open"},
		{"sub-rc02-late", "acct-rc02-late", "auth-rc02-late"},
	} {
		doReq(t, router, http.MethodPut, "/api/v1/subscriptions/"+sub.id, map[string]any{
			"id": sub.id, "name": sub.id, "provider_id": "anthropic", "plan_name": "Max",
			"billing_mode": "fixed_recurring", "currency": "USD", "monthly_fee_micros": 200_000_000,
			"billing_frequency": "monthly", "billing_anchor_day": 1, "activated_at_ms": jan1.UnixMilli(),
		}, nil)
		doReq(t, router, http.MethodPut, "/api/v1/upstream-accounts/"+sub.acct, map[string]any{
			"proxy_instance_id": "px1", "provider_id": "anthropic", "auth_id": sub.auth,
			"account_label": sub.acct, "auth_type": "oauth", "status": "active",
		}, nil)
		doReq(t, router, http.MethodPost, "/api/v1/upstream-accounts/"+sub.acct+"/subscription-link", map[string]any{
			"subscription_id": sub.id, "effective_from_ms": jan1.UnixMilli(),
		}, nil)
	}

	// Seed 1,000 initially unpriced events (batch size 500 -> 2 batches)
	allEvs := make([]api.IngestUsageEvent, 0, 1000)
	for i := 0; i < 950; i++ {
		allEvs = append(allEvs, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("rc02-open-%04d", i),
			RequestedAtMs: jan10.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", AuthID: "auth-rc02-open",
			ExecutedModel: "rc02-model", InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for i := 0; i < 50; i++ {
		allEvs = append(allEvs, api.IngestUsageEvent{
			ProxyInstanceID: "px1", RequestID: fmt.Sprintf("rc02-late-%04d", i),
			RequestedAtMs: jan10.Add(time.Duration(950+i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", AuthID: "auth-rc02-late",
			ExecutedModel: "rc02-model", InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for start := 0; start < len(allEvs); start += 200 {
		end := start + 200
		if end > len(allEvs) {
			end = len(allEvs)
		}
		doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			ProxyInstanceID: "px1", CollectionSource: "native_plugin", Events: allEvs[start:end],
		}, nil)
	}

	// Step 1: Set rate to $3.00/M effective Jan 1 and preview 1,000 events
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-rc02", map[string]any{
		"provider_id": "anthropic", "model_id": "rc02-model", "currency": "USD",
		"input_micros_per_1m": 3_000_000, "output_micros_per_1m": 15_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	var prev api.RepricePreviewResponse
	doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "rc02-model",
	}, &prev)
	if prev.AffectedEvents != 1000 || prev.MaxEventID != 1000 {
		t.Fatalf("expected 1000 previewed events, got %+v", prev)
	}

	// Step 2: Execute batch 1 (first 500 events repriced at $3.00/M), then simulate crash/restart!
	partJob, err := srv.ExecuteResumableReprice(context.Background(), api.RepriceRequestDTO{
		ProviderID: "anthropic", ModelID: "rc02-model",
		PreviewDigest: prev.PreviewDigest, MaxEventID: &prev.MaxEventID, MaxBatches: 1,
	})
	if err != nil || partJob.Status != "in_progress" || partJob.UpdatedEvents != 500 {
		t.Fatalf("batch 1 failed: job=%+v err=%v", partJob, err)
	}

	// Step 3: Service restarts (brand-new Server, zero shared memory)
	restartedStore, err := db.Open(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer restartedStore.Close()
	restartedSrv := api.NewServer(config.Config{
		DBDriver: "sqlite", DBDSN: dbPath, AllowUnauthenticated: true,
		HMACSalt: "ux022-secret-salt-0123456789abcdef", PricingSyncOffline: true,
	}, restartedStore)
	restartedSrv.SetClock(func() time.Time { return now.Add(time.Hour) })
	defer restartedSrv.CloseSSE()
	restartedRouter := restartedSrv.Handler()

	// Step 4: Retrospective pricing override changes applicable Jan 1 rate from $3.00/M -> $4.00/M!
	doReq(t, restartedRouter, http.MethodPut, "/api/v1/pricing/prc-rc02", map[string]any{
		"provider_id": "anthropic", "model_id": "rc02-model", "currency": "USD",
		"input_micros_per_1m": 4_000_000, "output_micros_per_1m": 20_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)

	// ALSO confirm invoice for sub-rc02-late mid-job (must STILL be protected independently on resume!)
	doReq(t, restartedRouter, http.MethodPut, "/api/v1/billing-periods/bp-rc02-late-jan", map[string]any{
		"id": "bp-rc02-late-jan", "subscription_id": "sub-rc02-late",
		"period_start_ms": jan1.UnixMilli(), "period_end_ms": feb1.UnixMilli(),
		"status": "closed", "currency": "USD", "base_fee_micros": 200_000_000,
		"confirmed_total_micros": 200_000_000,
	}, nil)

	// Step 5: Resume job -> remaining 450 open events MUST be priced at pinned $3.00/M (NOT $4.00/M!),
	// while the 50 sub-rc02-late events MUST be excluded!
	var resumed struct {
		Job api.RepriceJobDTO `json:"job"`
	}
	res := doReq(t, restartedRouter, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"job_id": partJob.ID,
	}, &resumed)
	if res.Code != http.StatusOK || resumed.Job.Status != "complete" {
		t.Fatalf("resume failed: %d %s", res.Code, res.Body.String())
	}
	if resumed.Job.UpdatedEvents != 950 || resumed.Job.ExcludedClosedEvents != 50 {
		t.Fatalf("expected 950 updated & 50 excluded, got %+v", resumed.Job)
	}

	var countAt3, countAt4 int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE subscription_id = 'sub-rc02-open' AND api_equiv_micros = 3000000`).Scan(&countAt3)
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE subscription_id = 'sub-rc02-open' AND api_equiv_micros = 4000000`).Scan(&countAt4)
	if countAt3 != 950 || countAt4 != 0 {
		t.Fatalf("RC02 violation: resumed job used mutated rate! countAt$3=%d (want 950), countAt$4=%d (want 0)", countAt3, countAt4)
	}
	var lateMutated int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE subscription_id = 'sub-rc02-late' AND pricing_status = 'priced'`).Scan(&lateMutated)
	if lateMutated != 0 {
		t.Fatalf("RC02 violation: newly confirmed invoice was NOT protected on resume (%d events mutated)", lateMutated)
	}
}

// RC03: Fail-closed, dimension-aware rollup verification:
//   - Propagates SQL/query errors and keeps job incomplete (rollups_rebuilt_at=NULL, completed_at=NULL)
//   - Catches cancelling discrepancies across hours, currencies, and subscriptions
//   - Catches request_count and total_tokens mismatches even when api_equiv_micros matches
//   - Allows clean resume once the DB issue is resolved
func TestUX02_3_RC03_FailClosedDimensionAwareRollupVerification(t *testing.T) {
	hr1 := time.Date(2026, 2, 10, 10, 0, 0, 0, time.UTC)
	hr2 := time.Date(2026, 2, 10, 11, 0, 0, 0, time.UTC)
	now := time.Date(2026, 2, 11, 12, 0, 0, 0, time.UTC)

	store, srv, router, _ := newUX022SQLiteServer(t, func() time.Time { return now }, "", "")

	// Seed events across 2 hours and 2 currencies (USD & EUR)
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-rc03-usd", map[string]any{
		"provider_id": "anthropic", "model_id": "rc03-usd", "currency": "USD",
		"input_micros_per_1m": 5_000_000, "output_micros_per_1m": 10_000_000,
		"cache_read_supported": true, "effective_from_ms": hr1.Add(-time.Hour).UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-rc03-eur", map[string]any{
		"provider_id": "openai", "model_id": "rc03-eur", "currency": "EUR",
		"input_micros_per_1m": 5_000_000, "output_micros_per_1m": 10_000_000,
		"cache_read_supported": true, "effective_from_ms": hr1.Add(-time.Hour).UnixMilli(), "pricing_source": "custom_override",
	}, nil)

	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{ProxyInstanceID: "px1", RequestID: "rc03-h1-usd", RequestedAtMs: hr1.Add(time.Minute).UnixMilli(), ProviderID: "anthropic", ExecutedModel: "rc03-usd", InputTokens: 1_000_000, TotalTokens: 1_000_000},
			{ProxyInstanceID: "px1", RequestID: "rc03-h2-usd", RequestedAtMs: hr2.Add(time.Minute).UnixMilli(), ProviderID: "anthropic", ExecutedModel: "rc03-usd", InputTokens: 1_000_000, TotalTokens: 1_000_000},
			{ProxyInstanceID: "px1", RequestID: "rc03-h1-eur", RequestedAtMs: hr1.Add(2 * time.Minute).UnixMilli(), ProviderID: "openai", ExecutedModel: "rc03-eur", InputTokens: 1_000_000, TotalTokens: 1_000_000},
		},
	}, nil)

	// Sanity: clean rollups pass verification
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err != nil {
		t.Fatalf("clean rollups failed verification: %v", err)
	}

	// 1. Cancelling discrepancy across HOURS (+$1 in hr1, -$1 in hr2 -> global sum unchanged!)
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros + 1000000 WHERE bucket_start = ? AND currency = 'USD'`, hr1.UnixMilli())
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros - 1000000 WHERE bucket_start = ? AND currency = 'USD'`, hr2.UnixMilli())
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err == nil {
		t.Fatalf("RC03 violation: cancelling hourly discrepancy (+$1 hr1 / -$1 hr2) passed verification!")
	}
	// Restore
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = 5000000 WHERE currency = 'USD'`)

	// 2. Cancelling discrepancy across CURRENCIES (+$1 in USD hr1, -€1 in EUR hr1 -> global sum unchanged!)
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros + 1000000 WHERE bucket_start = ? AND currency = 'USD'`, hr1.UnixMilli())
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros - 1000000 WHERE bucket_start = ? AND currency = 'EUR'`, hr1.UnixMilli())
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err == nil {
		t.Fatalf("RC03 violation: cancelling cross-currency discrepancy passed verification!")
	}
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = 5000000`)

	// 3. Request count mismatch (same api_equiv_micros & total_tokens!)
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET request_count = request_count + 1 WHERE bucket_start = ? AND currency = 'USD'`, hr1.UnixMilli())
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err == nil {
		t.Fatalf("RC03 violation: request_count mismatch passed verification!")
	}
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET request_count = 1`)

	// 4. Token count mismatch (same api_equiv_micros & request_count!)
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET total_tokens = total_tokens + 500 WHERE bucket_start = ? AND currency = 'USD'`, hr1.UnixMilli())
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err == nil {
		t.Fatalf("RC03 violation: total_tokens mismatch passed verification!")
	}
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET total_tokens = 1000000`)

	// 5. DB error during verification in a repricing job MUST abort and keep job incomplete!
	// Change USD rate to $7/M, preview, drop usage_rollups_hourly, execute -> MUST fail (500) and leave job incomplete!
	doReq(t, router, http.MethodPut, "/api/v1/pricing/prc-rc03-usd", map[string]any{
		"provider_id": "anthropic", "model_id": "rc03-usd", "currency": "USD",
		"input_micros_per_1m": 7_000_000, "output_micros_per_1m": 10_000_000,
		"cache_read_supported": true, "effective_from_ms": hr1.Add(-time.Hour).UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	var prev api.RepricePreviewResponse
	doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "rc03-usd",
	}, &prev)

	// Capture DDL of usage_rollups_hourly, then drop it so rebuild/verification fails with SQL error!
	var rollupDDL string
	if err := store.SQL.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_rollups_hourly'`).Scan(&rollupDDL); err != nil {
		t.Fatalf("read rollup DDL: %v", err)
	}
	if _, err := store.SQL.Exec(`DROP TABLE usage_rollups_hourly`); err != nil {
		t.Fatalf("drop rollups: %v", err)
	}

	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err == nil {
		t.Fatalf("RC03 violation: VerifyRollupsFromBucket returned nil when usage_rollups_hourly was missing!")
	}

	res := doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{
		"provider_id": "anthropic", "model_id": "rc03-usd",
		"preview_digest": prev.PreviewDigest, "max_event_id": prev.MaxEventID,
	}, nil)
	if res.Code != http.StatusInternalServerError {
		t.Fatalf("RC03 violation: reprice expected 500 when rollup verification fails, got %d: %s", res.Code, res.Body.String())
	}

	// Verify job persisted as incomplete (status='failed', rollups_rebuilt_at IS NULL, completed_at IS NULL)
	var jobID, st, lastErr string
	var rebuiltAt, compAt sql.NullInt64
	if err := store.SQL.QueryRow(`SELECT id, status, last_error, rollups_rebuilt_at, completed_at FROM pricing_reprice_jobs ORDER BY created_at DESC LIMIT 1`).Scan(&jobID, &st, &lastErr, &rebuiltAt, &compAt); err != nil {
		t.Fatalf("read failed job: %v", err)
	}
	if st == "complete" || rebuiltAt.Valid || compAt.Valid || lastErr == "" {
		t.Fatalf("RC03 violation: failed verification marked job complete or cleared error: status=%q rebuilt=%v comp=%v err=%q", st, rebuiltAt, compAt, lastErr)
	}

	// 6. Recreate usage_rollups_hourly and resume the failed job -> rebuilds, verifies, and completes!
	if _, err := store.SQL.Exec(rollupDDL); err != nil {
		t.Fatalf("recreate rollups: %v", err)
	}
	var recResp struct{ Job api.RepriceJobDTO `json:"job"` }
	res = doReq(t, router, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"job_id": jobID}, &recResp)
	if res.Code != http.StatusOK || recResp.Job.Status != "complete" || recResp.Job.RollupsRebuiltAtMs == nil || recResp.Job.CompletedAtMs == nil {
		t.Fatalf("expected failed job to resume and complete after DB recovery, got %d %s", res.Code, res.Body.String())
	}
	if err := srv.VerifyRollupsFromBucket(context.Background(), hr1.UnixMilli()); err != nil {
		t.Fatalf("post-recovery verification failed: %v", err)
	}
}

// RC04: Legacy pre-0005 installation upgrade migration conservatively marks zero-rate automated
// catalogue schedules as cache_read_supported=0 (protecting against free-cache mispricing) and
// revalidates them on the next sync to distinguish missing vs explicitly-free ("0") cache_read.
func TestUX02_3_RC04_LegacyCacheReadMigrationConservativeAndRevalidated(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_0004.db")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	// Apply ONLY migrations 0001..0004 (pre-0005 schema without cache_read_supported column)
	_, err = rawDB.Exec(`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`)
	if err != nil {
		t.Fatalf("create schema_migrations: %v", err)
	}
	migDir := filepath.Join("..", "db", "migrations")
	for _, m := range []struct{ ver, file string }{
		{"0001_init", "0001_init.sql"},
		{"0002_rollups_and_ledger", "0002_rollups_and_ledger.sql"},
		{"0003_rollup_backfill_and_integrity", "0003_rollup_backfill_and_integrity.sql"},
		{"0004_pricing_sync_and_provenance", "0004_pricing_sync_and_provenance.sql"},
	} {
		sqlBytes, rErr := os.ReadFile(filepath.Join(migDir, m.file))
		if rErr != nil {
			t.Fatalf("read %s: %v", m.file, rErr)
		}
		if _, eErr := rawDB.Exec(string(sqlBytes)); eErr != nil {
			t.Fatalf("exec %s: %v", m.file, eErr)
		}
		_, _ = rawDB.Exec(`INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)`, m.ver, time.Now().UnixMilli())
	}

	now := time.Date(2026, 2, 1, 10, 0, 0, 0, time.UTC)
	_, _ = rawDB.Exec(`INSERT INTO providers(id, display_name, token_semantics, billing_model, created_at) VALUES('anthropic', 'Anthropic', 'independent', 'subscription', ?)`, now.UnixMilli())
	// Insert pre-0005 models_dev schedules: 2 zero-rate (missing vs free) + 1 paid non-zero rate, plus feed ETag!
	for _, sc := range []struct {
		id, model string
		cr        int64
	}{
		{"prc-legacy-missing-cr", "legacy-missing-cr", 0},
		{"prc-legacy-free-cr", "legacy-free-cr", 0},
		{"prc-legacy-paid-cr", "legacy-paid-cr", 300_000},
	} {
		if _, err := rawDB.Exec(`
			INSERT INTO pricing_schedules(
				id, provider_id, model_id, service_tier, context_tier_min_tokens, currency,
				input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
				cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m,
				effective_from, pricing_source, version, content_digest, observed_at, validated_at,
				is_legacy_baseline, status, notes
			) VALUES(?, 'anthropic', ?, 'standard', 0, 'USD', 3000000, 15000000, ?, 0, 0, ?, 'models_dev', 1, 'old-digest', ?, ?, 0, 'active', 'pre-0005 row')
		`, sc.id, sc.model, sc.cr, now.Add(-24*time.Hour).UnixMilli(), now.UnixMilli(), now.UnixMilli()); err != nil {
			t.Fatalf("insert pre-0005 schedule %s: %v", sc.id, err)
		}
	}
	_, _ = rawDB.Exec(`
		INSERT INTO pricing_feed_state(feed_id, feed_url, etag, last_modified, status)
		VALUES('models_dev', 'http://placeholder', '"legacy-etag"', 'Mon, 01 Jan 2026 00:00:00 GMT', 'ok')
	`)
	_ = rawDB.Close()

	// Mock upstream models.dev feed that honours If-None-Match: "legacy-etag" with 304 (must NOT be hit!)
	var sawLegacyETag atomic.Bool
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == `"legacy-etag"` {
			sawLegacyETag.Store(true)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"revalidated-v2"`)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"anthropic": {
				"id": "anthropic",
				"models": {
					"legacy-missing-cr": {"id": "legacy-missing-cr", "cost": {"input": 3.0, "output": 15.0}},
					"legacy-free-cr":    {"id": "legacy-free-cr",    "cost": {"input": 3.0, "output": 15.0, "cache_read": 0}},
					"legacy-paid-cr":    {"id": "legacy-paid-cr",    "cost": {"input": 3.0, "output": 15.0, "cache_read": 0.3}}
				}
			}
		}`))
	}))
	defer primarySrv.Close()

	// Upgrade via db.Open (runs migrations 0005 + 0006!)
	store, err := db.Open(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("upgrade db.Open: %v", err)
	}
	defer store.Close()

	// 1. Immediately after upgrade (BEFORE sync): zero-rate rows MUST be cache_read_supported=0; paid row stays 1!
	checkCR := func(id string, want int) {
		t.Helper()
		var got int
		if err := store.SQL.QueryRow(`SELECT cache_read_supported FROM pricing_schedules WHERE id = ?`, id).Scan(&got); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if got != want {
			t.Fatalf("RC04 violation: %s cache_read_supported=%d, want %d", id, got, want)
		}
	}
	checkCR("prc-legacy-missing-cr", 0)
	checkCR("prc-legacy-free-cr", 0)
	checkCR("prc-legacy-paid-cr", 1)

	var etagAfterMig string
	_ = store.SQL.QueryRow(`SELECT etag FROM pricing_feed_state WHERE feed_id = 'models_dev'`).Scan(&etagAfterMig)
	if etagAfterMig != "" {
		t.Fatalf("RC04 violation: expected migration 0006 to clear stale ETag for revalidation, got %q", etagAfterMig)
	}

	srv := api.NewServer(config.Config{
		DBDriver: "sqlite", DBDSN: dbPath, AllowUnauthenticated: true,
		HMACSalt: "rc04-salt-0123456789abcdef",
		PricingPrimaryURL: primarySrv.URL, PricingSyncInterval: 24 * time.Hour, PricingStaleAfter: 48 * time.Hour,
	}, store)
	srv.SetClock(func() time.Time { return now })
	defer srv.CloseSSE()
	router := srv.Handler()

	// 2. Before sync: cached-read event for legacy-missing-cr MUST be partial_unsupported (NOT free $0!)
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "rc04-before-sync",
			RequestedAtMs: now.UnixMilli(), ProviderID: "anthropic", ExecutedModel: "legacy-missing-cr",
			InputTokens: 1_000_000, CacheReadTokens: 500_000, TotalTokens: 1_500_000,
		}},
	}, nil)
	var preStatus string
	var preMicros sql.NullInt64
	_ = store.SQL.QueryRow(`SELECT pricing_status, api_equiv_micros FROM usage_events WHERE request_id = 'rc04-before-sync'`).Scan(&preStatus, &preMicros)
	if preStatus != "partial_unsupported" || preMicros.Valid {
		t.Fatalf("RC04 violation: pre-sync legacy zero-rate cached-read event priced as status=%q micros=%+v, want partial_unsupported/NULL", preStatus, preMicros)
	}

	// 3. Run sync -> revalidates feed cleanly (no 304!), keeps missing unsupported, promotes explicit free "0" to supported!
	now = now.Add(time.Hour)
	run, err := srv.PricingSyncer().SyncNow(context.Background(), "manual")
	if err != nil || run.PrimaryStatus != "ok" {
		t.Fatalf("revalidation sync failed: run=%+v err=%v", run, err)
	}
	if sawLegacyETag.Load() {
		t.Fatalf("RC04 violation: sync sent stale pre-migration ETag and got 304 instead of revalidating!")
	}

	var missSup, freeSup int
	_ = store.SQL.QueryRow(`SELECT cache_read_supported FROM pricing_schedules WHERE provider_id='anthropic' AND model_id='legacy-missing-cr' AND effective_to IS NULL`).Scan(&missSup)
	_ = store.SQL.QueryRow(`SELECT cache_read_supported FROM pricing_schedules WHERE provider_id='anthropic' AND model_id='legacy-free-cr' AND effective_to IS NULL`).Scan(&freeSup)
	if missSup != 0 || freeSup != 1 {
		t.Fatalf("RC04 violation after revalidation: missing-cr=%d (want 0), free-cr=%d (want 1)", missSup, freeSup)
	}

	// Post-sync event on legacy-free-cr with cached tokens prices cleanly at $3.00 (input) + $0 (explicit free cache_read)!
	doReq(t, router, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{{
			ProxyInstanceID: "px1", RequestID: "rc04-after-sync-free",
			RequestedAtMs: now.Add(time.Minute).UnixMilli(), ProviderID: "anthropic", ExecutedModel: "legacy-free-cr",
			InputTokens: 1_000_000, CacheReadTokens: 500_000, TotalTokens: 1_500_000,
		}},
	}, nil)
	var freeSt string
	var freeMic int64
	_ = store.SQL.QueryRow(`SELECT pricing_status, api_equiv_micros FROM usage_events WHERE request_id = 'rc04-after-sync-free'`).Scan(&freeSt, &freeMic)
	if freeSt != "priced" || freeMic != 3_000_000 {
		t.Fatalf("expected revalidated free cache_read model to price at $3.00, got status=%q micros=%d", freeSt, freeMic)
	}
}

// RC05 (SQLite): Simultaneous barrier-synchronized acquisition of an EXPIRED existing lease
// with ZERO stagger allows strictly 1 winner across N concurrent independent syncers.
func TestUX02_3_RC05_AtomicExpiredLeaseAcquisitionSQLite(t *testing.T) {
	now := time.Date(2026, 2, 15, 12, 0, 0, 0, time.UTC)
	var hits atomic.Int32
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(80 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"anthropic":{"id":"anthropic","models":{"claude-sonnet-4-5":{"id":"claude-sonnet-4-5","cost":{"input":3.0,"output":15.0,"cache_read":0.3}}}}}`))
	}))
	defer primarySrv.Close()

	store, _, _, _ := newUX022SQLiteServer(t, func() time.Time { return now }, primarySrv.URL, "")

	// Pre-insert an EXPIRED existing lease held by a dead worker!
	if _, err := store.SQL.Exec(`
		INSERT INTO pricing_sync_leases(lease_key, holder_id, acquired_at, expires_at)
		VALUES('pricing_catalogue_sync', 'crashed-worker-old', ?, ?)
	`, now.Add(-10*time.Minute).UnixMilli(), now.Add(-5*time.Minute).UnixMilli()); err != nil {
		t.Fatalf("seed expired lease: %v", err)
	}

	const workers = 8
	syncers := make([]*pricing.Syncer, workers)
	cfg := config.Config{
		DBDriver: "sqlite", PricingPrimaryURL: primarySrv.URL,
		PricingSyncInterval: 24 * time.Hour, PricingStaleAfter: 48 * time.Hour,
	}
	for i := 0; i < workers; i++ {
		s := pricing.NewSyncer(cfg, store, fmt.Sprintf("worker-%d", i))
		s.SetClock(func() time.Time { return now })
		syncers[i] = s
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	var winners, alreadyRunning, otherErrs atomic.Int32
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start // ZERO stagger: all workers hit the expired lease simultaneously!
			_, err := syncers[idx].SyncNow(context.Background(), "manual")
			switch {
			case err == nil:
				winners.Add(1)
			case errors.Is(err, pricing.ErrSyncAlreadyRunning):
				alreadyRunning.Add(1)
			default:
				otherErrs.Add(1)
				t.Errorf("worker-%d unexpected err: %v", idx, err)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	if winners.Load() != 1 || alreadyRunning.Load() != workers-1 || otherErrs.Load() != 0 || hits.Load() != 1 {
		t.Fatalf("RC05 SQLite expired-lease race failed: winners=%d alreadyRunning=%d otherErrs=%d hits=%d",
			winners.Load(), alreadyRunning.Load(), otherErrs.Load(), hits.Load())
	}
}

// RC01–RC05 real PostgreSQL qualification suite (gated on ANALYTICS_TEST_PG_DSN).
// Specifically exercises simultaneous zero-stagger expired-lease takeover across independent
// PostgreSQL connections, immutable repricing snapshots across restart, bounded max_event_id,
// and dimension-aware fail-closed rollup verification on real PostgreSQL!
func TestUX02_3_PostgresRCQualification(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("ANALYTICS_TEST_PG_DSN"))
	if dsn == "" {
		t.Skip("ANALYTICS_TEST_PG_DSN not set; skipping real PostgreSQL UX-02.3 qualification suite")
	}

	rawDB, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("pgx open: %v", err)
	}
	if _, err := rawDB.Exec(`DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;`); err != nil {
		_ = rawDB.Close()
		t.Fatalf("reset pg schema: %v", err)
	}
	_ = rawDB.Close()

	var hits atomic.Int32
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(150 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"anthropic":{"id":"anthropic","models":{"claude-sonnet-4-5":{"id":"claude-sonnet-4-5","cost":{"input":3.0,"output":15.0,"cache_read":0.3}}}}}`))
	}))
	defer primarySrv.Close()

	store, err := db.Open(context.Background(), "postgres", dsn)
	if err != nil {
		t.Fatalf("db.Open postgres (0001..0006): %v", err)
	}
	defer store.Close()

	now := time.Date(2026, 2, 15, 12, 0, 0, 0, time.UTC)

	// 1. RC05: Simultaneous ZERO-STAGGER takeover of an EXPIRED existing lease across 8 independent
	// PostgreSQL connections (tests real PG READ COMMITTED EvalPlanQual atomicity!).
	if _, err := store.SQL.Exec(`
		INSERT INTO pricing_sync_leases(lease_key, holder_id, acquired_at, expires_at)
		VALUES('pricing_catalogue_sync', 'crashed-pg-worker', $1, $2)
	`, now.Add(-10*time.Minute).UnixMilli(), now.Add(-1*time.Minute).UnixMilli()); err != nil {
		t.Fatalf("seed expired PG lease: %v", err)
	}

	const workers = 8
	pgStores := make([]*db.Store, workers)
	pgSyncers := make([]*pricing.Syncer, workers)
	cfg := config.Config{
		DBDriver: "postgres", DBDSN: dsn, AllowUnauthenticated: true,
		HMACSalt: "pg-rc-qual-salt-0123456789abcdef",
		PricingPrimaryURL: primarySrv.URL, PricingSyncInterval: 24 * time.Hour, PricingStaleAfter: 48 * time.Hour,
	}
	for i := 0; i < workers; i++ {
		st, oErr := db.Open(context.Background(), "postgres", dsn)
		if oErr != nil {
			t.Fatalf("open pg worker %d: %v", i, oErr)
		}
		defer st.Close()
		pgStores[i] = st
		sy := pricing.NewSyncer(cfg, st, fmt.Sprintf("pg-worker-%d", i))
		sy.SetClock(func() time.Time { return now })
		pgSyncers[i] = sy
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	var winners, alreadyRunning, otherErrs atomic.Int32
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start // ZERO stagger!
			_, sErr := pgSyncers[idx].SyncNow(context.Background(), "manual")
			switch {
			case sErr == nil:
				winners.Add(1)
			case errors.Is(sErr, pricing.ErrSyncAlreadyRunning):
				alreadyRunning.Add(1)
			default:
				otherErrs.Add(1)
				t.Errorf("pg-worker-%d unexpected err: %v", idx, sErr)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	if winners.Load() != 1 || alreadyRunning.Load() != workers-1 || otherErrs.Load() != 0 || hits.Load() != 1 {
		t.Fatalf("RC05 PostgreSQL expired-lease race failed: winners=%d alreadyRunning=%d otherErrs=%d hits=%d",
			winners.Load(), alreadyRunning.Load(), otherErrs.Load(), hits.Load())
	}

	// 2. RC01 + RC02 + RC03 on PostgreSQL: mandatory preview, bounded max_event_id, immutable snapshot across restart,
	// and dimension-aware rollup verification (including catching cancelling hourly discrepancies!).
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	jan10 := time.Date(2026, 1, 10, 10, 0, 0, 0, time.UTC)
	jan10Hr2 := time.Date(2026, 1, 10, 11, 0, 0, 0, time.UTC)

	srv1 := api.NewServer(cfg, store)
	srv1.SetClock(func() time.Time { return now })
	defer srv1.CloseSSE()
	router1 := srv1.Handler()

	// Reject empty/unsigned execution on PostgreSQL
	if r := doReq(t, router1, http.MethodPost, "/api/v1/pricing/reprice", "", nil); r.Code != http.StatusBadRequest {
		t.Fatalf("PG RC01: expected 400 on empty body, got %d", r.Code)
	}
	if r := doReq(t, router1, http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"provider_id": "anthropic"}, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("PG RC01: expected 400 on missing preview_digest, got %d", r.Code)
	}

	// Seed 550 events (300 in hr1 + 250 in hr2 -> 2 batches)
	evBatch := make([]api.IngestUsageEvent, 0, 550)
	for i := 0; i < 300; i++ {
		evBatch = append(evBatch, api.IngestUsageEvent{
			ProxyInstanceID: "px-pg", RequestID: fmt.Sprintf("pgrc-h1-%03d", i),
			RequestedAtMs: jan10.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "pg-rc02-model",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for i := 0; i < 250; i++ {
		evBatch = append(evBatch, api.IngestUsageEvent{
			ProxyInstanceID: "px-pg", RequestID: fmt.Sprintf("pgrc-h2-%03d", i),
			RequestedAtMs: jan10Hr2.Add(time.Duration(i) * time.Second).UnixMilli(),
			ProviderID: "anthropic", ExecutedModel: "pg-rc02-model",
			InputTokens: 1_000_000, TotalTokens: 1_000_000,
		})
	}
	for startIdx := 0; startIdx < len(evBatch); startIdx += 200 {
		endIdx := startIdx + 200
		if endIdx > len(evBatch) {
			endIdx = len(evBatch)
		}
		doReq(t, router1, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			ProxyInstanceID: "px-pg", CollectionSource: "native_plugin", Events: evBatch[startIdx:endIdx],
		}, nil)
	}

	// Set override $3/M -> preview -> ingest 2 post-preview events -> run batch 1 (500 events)
	doReq(t, router1, http.MethodPut, "/api/v1/pricing/prc-pg-rc02", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-rc02-model", "currency": "USD",
		"input_micros_per_1m": 3_000_000, "output_micros_per_1m": 15_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)
	var pgPrev api.RepricePreviewResponse
	doReq(t, router1, http.MethodPost, "/api/v1/pricing/reprice/preview", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-rc02-model",
	}, &pgPrev)
	if pgPrev.AffectedEvents != 550 || pgPrev.MaxEventID != 550 {
		t.Fatalf("PG preview unexpected: %+v", pgPrev)
	}

	// Ingest 2 post-preview events (IDs 551, 552) and reset them to unpriced_model to prove exclusion
	doReq(t, router1, http.MethodPost, "/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		ProxyInstanceID: "px-pg", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{ProxyInstanceID: "px-pg", RequestID: "pgrc-post-1", RequestedAtMs: jan10Hr2.Add(500 * time.Second).UnixMilli(), ProviderID: "anthropic", ExecutedModel: "pg-rc02-model", InputTokens: 1_000_000, TotalTokens: 1_000_000},
			{ProxyInstanceID: "px-pg", RequestID: "pgrc-post-2", RequestedAtMs: jan10Hr2.Add(501 * time.Second).UnixMilli(), ProviderID: "anthropic", ExecutedModel: "pg-rc02-model", InputTokens: 1_000_000, TotalTokens: 1_000_000},
		},
	}, nil)
	_, _ = store.SQL.Exec(`UPDATE usage_events SET pricing_status='unpriced_model', api_equiv_micros=NULL WHERE id > $1`, pgPrev.MaxEventID)

	partJob, err := srv1.ExecuteResumableReprice(context.Background(), api.RepriceRequestDTO{
		ProviderID: "anthropic", ModelID: "pg-rc02-model",
		PreviewDigest: pgPrev.PreviewDigest, MaxEventID: &pgPrev.MaxEventID, MaxBatches: 1,
	})
	if err != nil || partJob.UpdatedEvents != 500 || partJob.Status != "in_progress" {
		t.Fatalf("PG batch 1 failed: job=%+v err=%v", partJob, err)
	}

	// Second Server instance (restart), change override to $4/M retrospectively, resume!
	srv2 := api.NewServer(cfg, pgStores[0])
	srv2.SetClock(func() time.Time { return now.Add(time.Hour) })
	defer srv2.CloseSSE()
	doReq(t, srv2.Handler(), http.MethodPut, "/api/v1/pricing/prc-pg-rc02", map[string]any{
		"provider_id": "anthropic", "model_id": "pg-rc02-model", "currency": "USD",
		"input_micros_per_1m": 4_000_000, "output_micros_per_1m": 20_000_000,
		"cache_read_supported": true, "effective_from_ms": jan1.UnixMilli(), "pricing_source": "custom_override",
	}, nil)

	var pgResumed struct{ Job api.RepriceJobDTO `json:"job"` }
	rRes := doReq(t, srv2.Handler(), http.MethodPost, "/api/v1/pricing/reprice", map[string]any{"job_id": partJob.ID}, &pgResumed)
	if rRes.Code != http.StatusOK || pgResumed.Job.Status != "complete" || pgResumed.Job.UpdatedEvents != 550 {
		t.Fatalf("PG RC02 resume failed: %d %s", rRes.Code, rRes.Body.String())
	}

	var pgAt3, pgAt4, pgPostMutated int
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE id <= 550 AND api_equiv_micros = 3000000`).Scan(&pgAt3)
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE id <= 550 AND api_equiv_micros = 4000000`).Scan(&pgAt4)
	_ = store.SQL.QueryRow(`SELECT COUNT(*) FROM usage_events WHERE id > 550 AND pricing_status != 'unpriced_model'`).Scan(&pgPostMutated)
	if pgAt3 != 550 || pgAt4 != 0 || pgPostMutated != 0 {
		t.Fatalf("PG RC01/RC02 violation: at$3=%d (want 550) at$4=%d (want 0) postMutated=%d (want 0)", pgAt3, pgAt4, pgPostMutated)
	}

	// RC03 on PostgreSQL: clean verification passes, cancelling hourly discrepancy FAILS!
	if err := srv2.VerifyRollupsFromBucket(context.Background(), jan10.UnixMilli()); err != nil {
		t.Fatalf("PG RC03 clean verify failed: %v", err)
	}
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros + 1000000 WHERE bucket_start = $1`, jan10.UnixMilli())
	_, _ = store.SQL.Exec(`UPDATE usage_rollups_hourly SET api_equiv_micros = api_equiv_micros - 1000000 WHERE bucket_start = $1`, jan10Hr2.UnixMilli())
	if err := srv2.VerifyRollupsFromBucket(context.Background(), jan10.UnixMilli()); err == nil {
		t.Fatalf("PG RC03 violation: cancelling hourly discrepancy passed verification on PostgreSQL!")
	}
}
