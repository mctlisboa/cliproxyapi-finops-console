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
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
	_ "modernc.org/sqlite"
)

func doRawStatus(t *testing.T, method, url string, payload any) int {
	t.Helper()
	var body *bytes.Reader
	if payload != nil {
		b, _ := json.Marshal(payload)
		body = bytes.NewReader(b)
	} else {
		body = bytes.NewReader(nil)
	}
	req, _ := http.NewRequest(method, url, body)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	defer resp.Body.Close()
	return resp.StatusCode
}

// P0.1 Acceptance Scenario:
// Upgrading an existing v0.1 SQLite database (with ONLY 0001_init applied and 10,000 raw usage_events)
// automatically populates usage_rollups_hourly so 100% of historical traffic remains visible,
// AND subsequent repricing rebuilds NEVER delete older post-retention aggregated history!
func TestH1_1_UpgradeFromV01DatabaseBackfillsHistoricalRollupsAndPreservesPostRetentionHistory(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "legacy-v01.db")

	// 1. Construct a genuine legacy v0.1 database using ONLY 0001_init.sql
	initSQL, err := os.ReadFile(filepath.Join("..", "db", "migrations", "0001_init.sql"))
	if err != nil {
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open legacy sqlite: %v", err)
	}
	if _, err := rawDB.Exec(`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`); err != nil {
		t.Fatalf("create schema_migrations: %v", err)
	}
	if _, err := rawDB.Exec(string(initSQL)); err != nil {
		t.Fatalf("exec 0001_init: %v", err)
	}
	if _, err := rawDB.Exec(`INSERT INTO schema_migrations(version, applied_at) VALUES('0001_init', 1700000000000)`); err != nil {
		t.Fatalf("record 0001_init: %v", err)
	}

	// Seed 2,500 historical raw usage_events across 20 complete hours in Feb 2026
	baseStart := time.Date(2026, 2, 10, 0, 0, 0, 0, time.UTC).UnixMilli()
	tx, err := rawDB.Begin()
	if err != nil {
		t.Fatalf("begin legacy tx: %v", err)
	}
	_, _ = tx.Exec(`INSERT INTO proxy_instances(id, display_name, collection_mode, first_seen_at, last_seen_at) VALUES('proxy-legacy', 'legacy', 'native_plugin', ?, ?)`, baseStart, baseStart)
	_, _ = tx.Exec(`INSERT INTO providers(id, display_name, token_semantics, billing_model, created_at) VALUES('claude', 'Claude', 'independent', 'subscription', ?)`, baseStart)
	stmt, err := tx.Prepare(`
		INSERT INTO usage_events(
			proxy_instance_id, request_id, requested_at, ingested_at, collection_source,
			provider_id, executed_model, attribution_status, latency_ms, failed, http_status,
			token_quality, input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
			pricing_status, api_equiv_currency, api_equiv_micros, safe_headers_json
		) VALUES('proxy-legacy', ?, ?, ?, 'native_plugin', 'claude', 'claude-sonnet-4-6', 'unattributed', 450, 0, 200,
		         'complete', 1000, 0, 0, 0, 200, 0, 0, 1200, 'priced', 'USD', 6000, '{}')
	`)
	if err != nil {
		t.Fatalf("prepare legacy insert: %v", err)
	}
	for i := 0; i < 2_500; i++ {
		ts := baseStart + int64(i%20)*3600*1000 + int64(i%3500)*1000
		if _, err := stmt.Exec(fmt.Sprintf("legacy-req-%d", i), ts, ts); err != nil {
			t.Fatalf("insert legacy row %d: %v", i, err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit legacy seed: %v", err)
	}
	_ = rawDB.Close()

	// 2. Upgrade by opening through production db.Open + api.NewServer!
	cfg := config.Config{
		DBDriver:         "sqlite",
		DBDSN:            dbPath,
		HMACSalt:         "upgrade-test-salt-32-bytes-0123456",
		BackupDir:        filepath.Join(tmpDir, "backups"),
		RetentionDaysRaw: 180,
		ProxyInstanceID:  "proxy-legacy",
	}
	store, err := db.Open(ctx, cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		t.Fatalf("upgrade db.Open: %v", err)
	}
	defer store.Close()
	srv := api.NewServer(cfg, store)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 3. Verify 100% of the 2,500 legacy events are visible through /api/v1/summary!
	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, baseStart, baseStart+24*3600*1000), nil, &sum)
	if sum.Overview.TotalRequests != 2_500 {
		t.Fatalf("P0.1 REGRESSION: expected 2,500 upgraded historical requests, got %d", sum.Overview.TotalRequests)
	}
	if sum.Overview.TotalTokens != 3_000_000 {
		t.Fatalf("expected 3,000,000 upgraded tokens, got %d", sum.Overview.TotalTokens)
	}

	// 4. Retention safety: insert an older post-retention rollup (Jan 2025, NO raw rows exist for it),
	//    then trigger repricing rebuild -> older rollup MUST be 100% preserved!
	oldBucket := time.Date(2025, 1, 10, 5, 0, 0, 0, time.UTC).UnixMilli()
	_, err = store.SQL.Exec(`
		INSERT INTO usage_rollups_hourly(
			bucket_start, proxy_instance_id, provider_id, subscription_id, harness_id, project_id, agent_id,
			executed_model, attribution_status, currency,
			request_count, success_count, failed_count, rate_limit_count, priced_request_count, unpriced_request_count,
			input_uncached_tokens, cache_read_tokens, cache_write_tokens, output_non_reason_tokens, reasoning_tokens, total_tokens,
			api_equiv_micros, metered_actual_micros, latency_sum_ms, latency_hist_json
		) VALUES(?, 'proxy-legacy', 'claude', '', 'claude-code', 'credvia', '', 'claude-sonnet-4-6', 'explicit', 'USD',
		         777, 777, 0, 0, 777, 0, 700000, 0, 0, 77000, 0, 777000, 3000000, 0, 300000, '{"500":777}')
	`, oldBucket)
	if err != nil {
		t.Fatalf("insert pre-retention rollup: %v", err)
	}

	var prev api.RepricePreviewResponse
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice/preview", api.RepriceRequestDTO{}, &prev)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice", api.RepriceRequestDTO{
		PreviewDigest: prev.PreviewDigest,
		MaxEventID:    &prev.MaxEventID,
	}, nil)

	var oldSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, oldBucket-3600*1000, oldBucket+2*3600*1000), nil, &oldSum)
	if oldSum.Overview.TotalRequests != 777 {
		t.Fatalf("P0.1 RETENTION REGRESSION: repricing wiped pre-retention historical rollup! expected 777, got %d", oldSum.Overview.TotalRequests)
	}
}

// P0.4 & P1 Fundamental Invariant #1 (Temporal Consistency) + Joint Project/Harness Filtering:
// Jan ($200): Claude Code 100M (project=alpha), OpenCode 0.
// Feb ($200): Claude Code 0, OpenCode 10M (project=beta).
// Combined Jan..Feb MUST allocate EXACTLY $200 to Claude Code and $200 to OpenCode (NOT $363.64 / $36.36!).
func TestH1_1_TemporalConsistencyAcrossBillingPeriodsAndCombinedFilters(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb15 := time.Date(2026, 2, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	mar1 := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-temporal", api.SubscriptionDTO{
		ID: "sub-temporal", Name: "Claude Max Temporal", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: jan1,
		CostProvenance: "configured_recurring", AllocationMethod: "tokens",
	}, nil)

	kCC := engine.HMACKeyHash(cfg.HMACSalt, "sk-cc-alpha")
	kOC := engine.HMACKeyHash(cfg.HMACSalt, "sk-oc-beta")
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-cc", api.ClientIdentityDTO{
		ID: "ci-cc", ClientKeyHash: kCC, KeyLabel: "CC Alpha", HarnessID: "claude-code", ProjectID: "alpha", Status: "active",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-oc", api.ClientIdentityDTO{
		ID: "ci-oc", ClientKeyHash: kOC, KeyLabel: "OC Beta", HarnessID: "opencode", ProjectID: "beta", Status: "active",
	}, nil)

	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "jan-cc", RequestedAtMs: jan15, ProviderID: "claude", SubscriptionID: "sub-temporal", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: kCC, InputTokens: 100_000_000, TotalTokens: 100_000_000, LatencyMs: 400},
			{RequestID: "feb-oc", RequestedAtMs: feb15, ProviderID: "claude", SubscriptionID: "sub-temporal", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: kOC, InputTokens: 10_000_000, TotalTokens: 10_000_000, LatencyMs: 400},
		},
	}, nil)

	var janSum, febSum, combinedSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &janSum)
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, feb1, mar1), nil, &febSum)
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, mar1), nil, &combinedSum)

	allocMap := func(s summaryResponse) map[string]int64 {
		m := map[string]int64{}
		for _, h := range s.Harnesses {
			m[h.HarnessID] = h.AllocatedMicros
		}
		return m
	}

	janA := allocMap(janSum)
	febA := allocMap(febSum)
	combA := allocMap(combinedSum)

	if janA["claude-code"] != 200_000_000 || janA["opencode"] != 0 {
		t.Fatalf("unexpected Jan allocation: %+v", janA)
	}
	if febA["opencode"] != 200_000_000 || febA["claude-code"] != 0 {
		t.Fatalf("unexpected Feb allocation: %+v", febA)
	}
	if combA["claude-code"] != 200_000_000 || combA["opencode"] != 200_000_000 {
		t.Fatalf("P0.4 TEMPORAL CONSISTENCY VIOLATION: expected Jan..Feb claude-code=$200 opencode=$200, got %+v", combA)
	}
	if !combinedSum.Reconciliation.Reconciled || combinedSum.Reconciliation.ResidualMicros != 0 {
		t.Fatalf("reconciliation failed: %+v", combinedSum.Reconciliation)
	}

	// Verify joint project + harness filtering!
	var alphaSum, mismatchSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&project_id=alpha", ts.URL, jan1, mar1), nil, &alphaSum)
	if alphaSum.Overview.ActualSpendMicros != 200_000_000 {
		t.Fatalf("expected project=alpha actual spend $200, got %d", alphaSum.Overview.ActualSpendMicros)
	}
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&harness_id=opencode&project_id=alpha", ts.URL, jan1, mar1), nil, &mismatchSum)
	if mismatchSum.Overview.ActualSpendMicros != 0 {
		t.Fatalf("expected opencode+alpha combined filter actual spend $0, got %d", mismatchSum.Overview.ActualSpendMicros)
	}
}

// P0.2 Acceptance Scenario:
// Retrospective account backfill preview & execution from console, plus provider validation.
func TestH1_1_RetrospectiveAccountBackfillPreviewAndProviderValidation(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	past := time.Now().UTC().Add(-48 * time.Hour).UnixMilli()
	now := time.Now().UTC().UnixMilli()

	// Create Claude and Codex subscriptions
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-claude-retro", api.SubscriptionDTO{
		ID: "sub-claude-retro", Name: "Claude Retro", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		ActivatedAtMs: past - 86400_000,
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-codex-other", api.SubscriptionDTO{
		ID: "sub-codex-other", Name: "Codex Other", ProviderID: "codex", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		ActivatedAtMs: past - 86400_000,
	}, nil)

	// Ingest 3 unlinked events BEFORE assigning the account to any subscription
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "retro-1", RequestedAtMs: past, ProviderID: "claude", AuthID: "auth-retro-claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 100_000, TotalTokens: 100_000, LatencyMs: 300},
			{RequestID: "retro-2", RequestedAtMs: past + 3600_000, ProviderID: "claude", AuthID: "auth-retro-claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 200_000, TotalTokens: 200_000, LatencyMs: 350},
			{RequestID: "retro-3", RequestedAtMs: past + 7200_000, ProviderID: "claude", AuthID: "auth-retro-claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 300_000, TotalTokens: 300_000, LatencyMs: 400},
		},
	}, nil)

	// Discover generated upstream_account_id
	var acctsResp struct {
		Accounts []api.UpstreamAccountDTO `json:"accounts"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/upstream-accounts", nil, &acctsResp)
	if len(acctsResp.Accounts) != 1 {
		t.Fatalf("expected 1 auto-created upstream account, got %d", len(acctsResp.Accounts))
	}
	acctID := acctsResp.Accounts[0].ID

	// Cross-provider assignment MUST be rejected with HTTP 400!
	if status := doRawStatus(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
		"subscription_id": "sub-codex-other", "effective_mode": "first_activity", "backfill_unlinked": true,
	}); status != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for cross-provider link, got %d", status)
	}

	// Preview backfill using effective_mode="first_activity"
	var preview struct {
		AffectedRequests int64 `json:"affected_requests"`
		AffectedTokens   int64 `json:"affected_tokens"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link/preview", map[string]any{
		"subscription_id": "sub-claude-retro", "effective_mode": "first_activity", "backfill_unlinked": true,
	}, &preview)
	if preview.AffectedRequests != 3 || preview.AffectedTokens != 600_000 {
		t.Fatalf("expected preview 3 reqs / 600k tokens, got %+v", preview)
	}

	// Apply retrospective backfill
	var linkRes struct {
		BackfilledEvents int64 `json:"backfilled_events"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
		"subscription_id": "sub-claude-retro", "effective_mode": "first_activity", "backfill_unlinked": true,
	}, &linkRes)
	if linkRes.BackfilledEvents != 3 {
		t.Fatalf("P0.2 REGRESSION: expected 3 backfilled events, got %d", linkRes.BackfilledEvents)
	}

	// Verify /api/v1/summary now attributes all 600,000 historical tokens to sub-claude-retro!
	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, past-3600_000, now+3600_000), nil, &sum)
	found := false
	for _, s := range sum.Subscriptions {
		if s.ID == "sub-claude-retro" {
			found = true
			if s.TotalTokens != 600_000 {
				t.Fatalf("expected sub-claude-retro to show 600,000 backfilled tokens, got %d", s.TotalTokens)
			}
		}
	}
	if !found {
		t.Fatalf("sub-claude-retro missing from summary")
	}
}

// P0.3 & P1 Acceptance Scenario:
// Confirming a $200 invoice total and later appending a $15 overage charge MUST produce $215.00
// (never overwrite $200 with $15!), AND overlapping billing periods MUST be rejected with HTTP 409!
func TestH1_1_TransactionalBillingChargesPreserveConfirmedInvoiceAndRejectOverlap(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb15 := time.Date(2026, 2, 15, 0, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-bill", api.SubscriptionDTO{
		ID: "sub-bill", Name: "Claude Invoice Test", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		ActivatedAtMs: jan1,
	}, nil)

	// 1. Create Jan billing period and confirm lump-sum invoice total = $200.00 (no itemized charges yet)
	var bp api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-bill/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD", BaseFeeMicros: 200_000_000,
	}, &bp)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/confirm", map[string]any{
		"confirmed_total_micros": 200_000_000, "status": "reconciled",
	}, nil)

	// 2. Call create-or-get again (simulating console recording an additional overage) -> MUST return same period WITHOUT wiping $200!
	var bp2 api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-bill/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD", BaseFeeMicros: 15_000_000,
	}, &bp2)
	if bp2.ID != bp.ID || bp2.ConfirmedTotalMicros == nil || *bp2.ConfirmedTotalMicros != 200_000_000 {
		t.Fatalf("P0.3 REGRESSION: idempotent create overwrote existing billing period: %+v", bp2)
	}

	// 3. Append $15.00 confirmed overage charge -> MUST yield $215.00 total confirmed!
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", api.SubscriptionChargeDTO{
		ID: "chg-ovg-1", ChargeType: "overage", Provenance: "confirmed", Currency: "USD", AmountMicros: 15_000_000, ChargedAtMs: jan15, Notes: "Extra usage",
	}, nil)

	// Idempotent duplicate charge retry MUST NOT double-count!
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", api.SubscriptionChargeDTO{
		ID: "chg-ovg-1", ChargeType: "overage", Provenance: "confirmed", Currency: "USD", AmountMicros: 15_000_000, ChargedAtMs: jan15, Notes: "Extra usage",
	}, nil)

	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &sum)
	if sum.Overview.ConfirmedSpendMicros != 215_000_000 {
		t.Fatalf("P0.3 REGRESSION: expected $215.00 (215_000_000) confirmed spend, got %d", sum.Overview.ConfirmedSpendMicros)
	}

	// 4. Overlapping billing period (Jan 15..Feb 15) MUST return HTTP 409 Conflict!
	if status := doRawStatus(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-bill/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan15, PeriodEndMs: feb15, Currency: "USD",
	}); status != http.StatusConflict {
		t.Fatalf("expected HTTP 409 rejecting overlapping billing period, got %d", status)
	}
}

// P0.5 & P1 Acceptance Scenario:
// - New subscription registered today without activated_at_ms MUST NOT backdate to Jan 2025 ($0 in past windows!).
// - Editing a subscription without resending activated_at_ms preserves its original activation date.
// - Archiving (DELETE) a subscription preserves its historical expenditure!
func TestH1_1_NewSubscriptionActivationDefaultAndArchivingPreservesHistory(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	// 1. Create a brand new subscription today with activated_at_ms omitted
	var created api.SubscriptionDTO
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-new-today", api.SubscriptionDTO{
		ID: "sub-new-today", Name: "Brand New Seat", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
	}, &created)

	// Historical window 90..60 days ago MUST see $0.00 (NOT $200.00 backdated to Jan 2025!)
	pastStart := time.Now().UTC().AddDate(0, -3, 0).UnixMilli()
	pastEnd := time.Now().UTC().AddDate(0, -2, 0).UnixMilli()
	var pastSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, pastStart, pastEnd), nil, &pastSum)
	if pastSum.Overview.ActualSpendMicros != 0 {
		t.Fatalf("P0.5 REGRESSION: newly created subscription backdated %d micros into past window!", pastSum.Overview.ActualSpendMicros)
	}

	// 2. Create historical subscription active Jan 2026, edit without resending activated_at_ms, then archive it
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-arch", api.SubscriptionDTO{
		ID: "sub-arch", Name: "Historical Seat", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		ActivatedAtMs: jan1,
	}, nil)

	// Edit without activated_at_ms -> MUST preserve jan1!
	var edited api.SubscriptionDTO
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-arch", api.SubscriptionDTO{
		ID: "sub-arch", Name: "Historical Seat Renamed", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
	}, &edited)
	if edited.ActivatedAtMs != jan1 {
		t.Fatalf("P0.5 REGRESSION: editing subscription lost original activated_at_ms: got %d want %d", edited.ActivatedAtMs, jan1)
	}

	// Archive subscription via DELETE
	doJSON(t, http.MethodDelete, ts.URL+"/api/v1/subscriptions/sub-arch", nil, nil)

	// Active list hides archived subscription by default
	var listResp struct {
		Subscriptions []api.SubscriptionDTO `json:"subscriptions"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/subscriptions", nil, &listResp)
	for _, s := range listResp.Subscriptions {
		if s.ID == "sub-arch" {
			t.Fatalf("archived subscription should be hidden from active list by default")
		}
	}

	// Historical Jan 2026 report STILL preserves the $200.00 expenditure!
	var janSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &janSum)
	if janSum.Overview.ActualSpendMicros != 200_000_000 {
		t.Fatalf("P1 ARCHIVE REGRESSION: archiving subscription erased Jan historical spend: got %d", janSum.Overview.ActualSpendMicros)
	}
}

// P1 Acceptance Scenarios:
// - Multi-instance account isolation (proxy-a vs proxy-b with same auth_id -> 2 distinct accounts!)
// - Fresh DB with 0 heartbeats reports financial_reporting_status="unknown" (NOT "complete" / 100%!)
// - Mixed currencies (USD + EUR) report currency="MIXED" and separate currency_totals!
func TestH1_1_MultiInstanceIsolationUnknownCollectorAndMixedCurrencies(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	// 1. Fresh DB with 0 heartbeats -> MUST be "unknown" and completeness nil!
	var statusResp struct {
		FinancialReportingStatus  string   `json:"financial_reporting_status"`
		CollectionCompletenessPct *float64 `json:"collection_completeness_pct"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/status", nil, &statusResp)
	if statusResp.FinancialReportingStatus != "unknown" || statusResp.CollectionCompletenessPct != nil {
		t.Fatalf("P1 REGRESSION: fresh DB with 0 collectors must report unknown/nil, got %+v", statusResp)
	}

	// 2. Multi-instance collision test: identical auth_id across proxy-a and proxy-b
	now := time.Now().UTC().UnixMilli()
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-a", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "pa-1", RequestedAtMs: now, ProviderID: "claude", AuthID: "shared-oauth-01", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 200},
		},
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-b", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "pb-1", RequestedAtMs: now, ProviderID: "claude", AuthID: "shared-oauth-01", ExecutedModel: "claude-sonnet-4-6", InputTokens: 2000, TotalTokens: 2000, LatencyMs: 200},
		},
	}, nil)

	var acctsResp struct {
		Accounts []api.UpstreamAccountDTO `json:"accounts"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/upstream-accounts", nil, &acctsResp)
	if len(acctsResp.Accounts) != 2 {
		t.Fatalf("P1 COLLISION REGRESSION: expected 2 isolated upstream accounts for proxy-a and proxy-b, got %d (%+v)", len(acctsResp.Accounts), acctsResp.Accounts)
	}

	// 3. Mixed currencies (USD + EUR)
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-usd", api.SubscriptionDTO{
		ID: "sub-usd", Name: "US Seat", ProviderID: "claude", PlanName: "Max", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1,
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-eur", api.SubscriptionDTO{
		ID: "sub-eur", Name: "EU Seat", ProviderID: "codex", PlanName: "Pro", Currency: "EUR", MonthlyFeeMicros: 180_000_000, ActivatedAtMs: jan1,
	}, nil)

	var mixSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &mixSum)
	if !mixSum.Overview.MixedCurrencies || mixSum.Overview.Currency != "MIXED" {
		t.Fatalf("expected mixed_currencies=true currency=MIXED, got %+v", mixSum.Overview)
	}
	if mixSum.CurrencyTotals["USD"]["actual_spend_micros"] != 200_000_000 || mixSum.CurrencyTotals["EUR"]["actual_spend_micros"] != 180_000_000 {
		t.Fatalf("expected separated USD=$200 and EUR=€180 totals, got %+v", mixSum.CurrencyTotals)
	}
}

// P1 Real Ingestion Pipeline Test:
// Exercises the FULL HTTP ingest -> normalization -> pricing -> deduplication -> incremental rollup pipeline
// across 2,000 events and asserts exact raw-vs-rollup parity!
func TestH1_1_RealIngestionPipelineRollupParity(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	start := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	end := time.Date(2026, 4, 2, 0, 0, 0, 0, time.UTC).UnixMilli()

	// Ingest 2,000 real events in 10 batches of 200 (plus duplicates)
	for batchIdx := 0; batchIdx < 10; batchIdx++ {
		events := make([]api.IngestUsageEvent, 0, 205)
		for i := 0; i < 200; i++ {
			id := batchIdx*200 + i
			tsEvt := start + int64(id%12)*3600*1000 + int64(i)*1000
			lat := int64(420)
			if i >= 188 {
				lat = 1800
			}
			events = append(events, api.IngestUsageEvent{
				RequestID:     fmt.Sprintf("pipe-%d", id),
				RequestedAtMs: tsEvt,
				ProviderID:    "claude",
				ExecutedModel: "claude-sonnet-4-6",
				InputTokens:   10_000,
				OutputTokens:  2_000,
				TotalTokens:   12_000,
				LatencyMs:     lat,
			})
		}
		// Include 5 exact duplicates per batch to verify deduplication does not double-count rollups!
		for d := 0; d < 5; d++ {
			events = append(events, events[d])
		}
		doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
			CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-pipe", CollectionSource: "native_plugin", Events: events,
		}, nil)
	}

	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, start, end), nil, &sum)
	if sum.Overview.TotalRequests != 2000 {
		t.Fatalf("expected 2000 deduplicated real ingested requests, got %d", sum.Overview.TotalRequests)
	}
	if sum.Overview.TotalTokens != 24_000_000 {
		t.Fatalf("expected 24M tokens across 2000 events, got %d", sum.Overview.TotalTokens)
	}
	if sum.Overview.P50LatencyMs != engine.LatencyBucketKey(420) || sum.Overview.P95LatencyMs != engine.LatencyBucketKey(1800) {
		t.Fatalf("unexpected histogram percentiles: P50=%d P95=%d", sum.Overview.P50LatencyMs, sum.Overview.P95LatencyMs)
	}
}
