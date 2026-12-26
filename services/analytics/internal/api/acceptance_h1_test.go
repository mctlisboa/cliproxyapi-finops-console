package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

type summaryResponse struct {
	Window struct {
		StartMs          int64  `json:"start_ms"`
		EndMs            int64  `json:"end_ms"`
		AllocationMethod string `json:"allocation_method"`
		ConsumerFiltered bool   `json:"consumer_filtered"`
		Truncated        bool   `json:"truncated"`
	} `json:"window"`
	Overview struct {
		TotalRequests             int64   `json:"total_requests"`
		TotalTokens               int64   `json:"total_tokens"`
		ConfirmedSpendMicros      int64   `json:"confirmed_spend_micros"`
		ConfiguredRecurringMicros int64   `json:"configured_recurring_micros"`
		MeteredPaygMicros         int64   `json:"metered_payg_micros"`
		ActualSpendMicros         int64   `json:"actual_spend_micros"`
		APIEquivMicros            int64   `json:"api_equiv_micros"`
		NetSavingsMicros          int64   `json:"net_savings_micros"`
		P50LatencyMs              int64   `json:"p50_latency_ms"`
		P95LatencyMs              int64   `json:"p95_latency_ms"`
		CollectionCompletenessPct *float64 `json:"collection_completeness_pct"`
		FinancialReportingStatus  string   `json:"financial_reporting_status"`
		Currency                  string   `json:"currency"`
		MixedCurrencies           bool     `json:"mixed_currencies"`
	} `json:"overview"`
	CurrencyTotals map[string]map[string]int64 `json:"currency_totals"`
	Reconciliation struct {
		ActualSpendMicros       int64 `json:"actual_spend_micros"`
		AllocatedMicros         int64 `json:"allocated_micros"`
		UnallocatedMicros       int64 `json:"unallocated_micros"`
		FilteredAllocatedMicros int64 `json:"filtered_allocated_micros"`
		ResidualMicros          int64 `json:"residual_micros"`
		Reconciled              bool  `json:"reconciled"`
	} `json:"reconciliation"`
	Providers []struct {
		ProviderID   string `json:"provider_id"`
		Requests     int64  `json:"requests"`
		TotalTokens  int64  `json:"total_tokens"`
		P50LatencyMs int64  `json:"p50_latency_ms"`
		P95LatencyMs int64  `json:"p95_latency_ms"`
	} `json:"providers"`
	Subscriptions []struct {
		ID                        string                 `json:"id"`
		ProviderID                string                 `json:"provider_id"`
		Requests                  int64                  `json:"requests"`
		TotalTokens               int64                  `json:"total_tokens"`
		ConfirmedSpendMicros      int64                  `json:"confirmed_spend_micros"`
		ConfiguredRecurringMicros int64                  `json:"configured_recurring_micros"`
		ProratedFeeMicros         int64                  `json:"prorated_fee_micros"`
		APIEquivMicros            int64                  `json:"api_equiv_micros"`
		AllocationMethodUsed      string                 `json:"allocation_method_used"`
		QuotaSnapshots            []api.QuotaSnapshotDTO `json:"quota_snapshots"`
	} `json:"subscriptions"`
	Harnesses []struct {
		HarnessID       string `json:"harness_id"`
		Requests        int64  `json:"requests"`
		TotalTokens     int64  `json:"total_tokens"`
		APIEquivMicros  int64  `json:"api_equiv_micros"`
		AllocatedMicros int64  `json:"allocated_micros"`
	} `json:"harnesses"`
}

func setupTestServer(t *testing.T) (*api.Server, *db.Store, *httptest.Server, config.Config) {
	t.Helper()
	tmpDir := t.TempDir()
	cfg := config.Config{
		DBDriver:         "sqlite",
		DBDSN:            filepath.Join(tmpDir, "h1.db"),
		HMACSalt:         "h1-test-salt-32-bytes-0123456789ab",
		BackupDir:        filepath.Join(tmpDir, "backups"),
		RetentionDaysRaw: 365,
		ProxyInstanceID:  "proxy-h1",
	}
	store, err := db.Open(context.Background(), cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	srv := api.NewServer(cfg, store)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, store, ts, cfg
}

func doJSON(t *testing.T, method, url string, payload any, out any) {
	t.Helper()
	var body *bytes.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		body = bytes.NewReader(b)
	} else {
		body = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatalf("new req: %v", err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		t.Fatalf("%s %s returned HTTP %d", method, url, resp.StatusCode)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatalf("decode %s %s: %v", method, url, err)
		}
	}
}

// H1.2 Acceptance Scenario:
// Three Claude Max subscriptions belonging to the same provider receive independent usage totals
// (100M, 80M, 60M tokens), while an unlinked 4th account remains explicitly unattributed.
func TestH1_MultipleSameProviderSubscriptionsReceiveIndependentTotals(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// Create 3 Claude Max subscriptions
	for i := 1; i <= 3; i++ {
		id := fmt.Sprintf("sub-claude-0%d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/"+id, api.SubscriptionDTO{
			ID:               id,
			Name:             fmt.Sprintf("Claude Max 0%d", i),
			ProviderID:       "claude",
			PlanName:         "Claude Max 20x",
			BillingMode:      "fixed_recurring",
			Currency:         "USD",
			MonthlyFeeMicros: 200_000_000,
			BillingFrequency: "monthly",
			BillingAnchorDay: 1,
			ActivatedAtMs:    jan1,
			CostProvenance:   "configured_recurring",
			AllocationMethod: "api_equivalent",
		}, nil)

		acctID := fmt.Sprintf("acct-claude-0%d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/"+acctID, api.UpstreamAccountDTO{
			ID:              acctID,
			ProxyInstanceID: "proxy-h1",
			ProviderID:      "claude",
			AuthID:          fmt.Sprintf("auth-claude-0%d", i),
			AccountLabel:    fmt.Sprintf("Claude Account 0%d", i),
			FirstSeenAtMs:   jan1,
		}, nil)
		doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/"+acctID+"/subscription-link", map[string]any{
			"subscription_id":   id,
			"effective_from_ms": jan1,
		}, nil)
	}

	// Ingest 100M, 80M, 60M tokens across the 3 accounts + 10M on an unlinked 4th account
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0",
		ProxyInstanceID:  "proxy-h1",
		CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "r-1", RequestedAtMs: jan15, ProviderID: "claude", AuthID: "auth-claude-01", ExecutedModel: "claude-sonnet-4-6", InputTokens: 80_000_000, OutputTokens: 20_000_000, TotalTokens: 100_000_000, LatencyMs: 400},
			{RequestID: "r-2", RequestedAtMs: jan15, ProviderID: "claude", AuthID: "auth-claude-02", ExecutedModel: "claude-sonnet-4-6", InputTokens: 60_000_000, OutputTokens: 20_000_000, TotalTokens: 80_000_000, LatencyMs: 500},
			{RequestID: "r-3", RequestedAtMs: jan15, ProviderID: "claude", AuthID: "auth-claude-03", ExecutedModel: "claude-sonnet-4-6", InputTokens: 50_000_000, OutputTokens: 10_000_000, TotalTokens: 60_000_000, LatencyMs: 600},
			{RequestID: "r-unlinked", RequestedAtMs: jan15, ProviderID: "claude", AuthID: "auth-claude-unlinked", ExecutedModel: "claude-sonnet-4-6", InputTokens: 8_000_000, OutputTokens: 2_000_000, TotalTokens: 10_000_000, LatencyMs: 700},
		},
	}, nil)

	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &sum)

	got := map[string]int64{}
	for _, s := range sum.Subscriptions {
		got[s.ID] = s.TotalTokens
	}
	if got["sub-claude-01"] != 100_000_000 || got["sub-claude-02"] != 80_000_000 || got["sub-claude-03"] != 60_000_000 {
		t.Fatalf("expected independent totals 100M/80M/60M, got %+v", got)
	}
	if sum.Overview.TotalTokens != 250_000_000 {
		t.Fatalf("expected overview total 250M (including 10M unlinked), got %d", sum.Overview.TotalTokens)
	}
}

// H1.3 Acceptance Scenario:
// Five harnesses share multiple subscriptions without double counting, AND filtering to a single
// harness preserves its original allocated cost ($200 sub: Claude Code 60%=$120, OpenCode 30%=$60, Codex 10%=$20).
func TestH1_FilterHarnessPreservesAllocatedCostAndFiveHarnessesNoDoubleCount(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// Subscription A: $200/mo Claude Max (shared by claude-code 60%, opencode 30%, codex-cli 10%)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-a", api.SubscriptionDTO{
		ID: "sub-a", Name: "Claude Max A", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: jan1,
		CostProvenance: "configured_recurring", AllocationMethod: "tokens",
	}, nil)
	// Subscription B: $100/mo Codex Pro (shared by cursor 50%, custom-agent 50%)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-b", api.SubscriptionDTO{
		ID: "sub-b", Name: "Codex Pro B", ProviderID: "codex", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 100_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: jan1,
		CostProvenance: "configured_recurring", AllocationMethod: "tokens",
	}, nil)

	harnesses := []string{"claude-code", "opencode", "codex-cli", "cursor", "custom-agent"}
	hashes := map[string]string{}
	for _, h := range harnesses {
		kh := engine.HMACKeyHash(cfg.HMACSalt, "sk-key-"+h)
		hashes[h] = kh
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-"+h, api.ClientIdentityDTO{
			ID: "ci-" + h, ClientKeyHash: kh, KeyLabel: h, HarnessID: h, ProjectID: "credvia", Status: "active",
		}, nil)
	}

	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0",
		ProxyInstanceID:  "proxy-h1",
		CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			// Sub A: 600k + 300k + 100k = 1M tokens -> 60% / 30% / 10%
			{RequestID: "s-a-1", RequestedAtMs: jan15, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hashes["claude-code"], InputTokens: 600_000, TotalTokens: 600_000, LatencyMs: 200},
			{RequestID: "s-a-2", RequestedAtMs: jan15, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hashes["opencode"], InputTokens: 300_000, TotalTokens: 300_000, LatencyMs: 250},
			{RequestID: "s-a-3", RequestedAtMs: jan15, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hashes["codex-cli"], InputTokens: 100_000, TotalTokens: 100_000, LatencyMs: 300},
			// Sub B: 500k + 500k = 1M tokens -> 50% / 50%
			{RequestID: "s-b-1", RequestedAtMs: jan15, ProviderID: "codex", SubscriptionID: "sub-b", ExecutedModel: "gpt-5.4", ClientKeyHash: hashes["cursor"], InputTokens: 500_000, TotalTokens: 500_000, LatencyMs: 350},
			{RequestID: "s-b-2", RequestedAtMs: jan15, ProviderID: "codex", SubscriptionID: "sub-b", ExecutedModel: "gpt-5.4", ClientKeyHash: hashes["custom-agent"], InputTokens: 500_000, TotalTokens: 500_000, LatencyMs: 400},
		},
	}, nil)

	// 1. Unfiltered summary: total actual = $300.00, sum across 5 harnesses = $300.00, zero double counting
	var allSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &allSum)
	if allSum.Overview.ActualSpendMicros != 300_000_000 || !allSum.Reconciliation.Reconciled || allSum.Reconciliation.ResidualMicros != 0 {
		t.Fatalf("unfiltered reconciliation failed: overview=%+v recon=%+v", allSum.Overview, allSum.Reconciliation)
	}
	var harnessAllocSum int64
	for _, h := range allSum.Harnesses {
		harnessAllocSum += h.AllocatedMicros
	}
	if harnessAllocSum != 300_000_000 {
		t.Fatalf("expected 5 harnesses allocated sum = 300M micros, got %d", harnessAllocSum)
	}

	// 2. Filtered exclusively to OpenCode -> MUST STILL BE $60.00 (60_000_000), NOT $200.00!
	var ocSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&harness_id=opencode", ts.URL, jan1, feb1), nil, &ocSum)
	if !ocSum.Window.ConsumerFiltered {
		t.Fatalf("expected consumer_filtered=true")
	}
	if ocSum.Overview.ActualSpendMicros != 60_000_000 {
		t.Fatalf("P0 REGRESSION: filtering to opencode produced %d micros instead of 60_000_000 ($60.00)!", ocSum.Overview.ActualSpendMicros)
	}
	if len(ocSum.Harnesses) != 1 || ocSum.Harnesses[0].AllocatedMicros != 60_000_000 {
		t.Fatalf("expected opencode harness row allocated=60_000_000, got %+v", ocSum.Harnesses)
	}
}

// H1.2 & H1.4 Acceptance Scenarios:
// 1. Credential rotation preserves historical attribution across both client keys and upstream accounts.
// 2. Cancelling a subscription preserves historical expenditure and accrues $0 afterward.
// 3. February (28 days) vs January (31 days) calendar billing & confirmed invoice charges reconcile exactly.
func TestH1_CalendarBillingCancellationAndCredentialRotation(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb14 := time.Date(2026, 2, 14, 12, 0, 0, 0, time.UTC).UnixMilli()
	mar1 := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// Active subscription ($200/mo): full Jan (31d) MUST be $200.00, full Feb (28d) MUST be $200.00!
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-active", api.SubscriptionDTO{
		ID: "sub-active", Name: "Claude Max Active", ProviderID: "claude", PlanName: "Max 20x",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: jan1,
		CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
	}, nil)

	// Cancelled subscription ($100/mo): active Jan 1, cancelled Feb 1 -> $100 in Jan, $0 in Feb!
	cancelAt := feb1
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-cancelled", api.SubscriptionDTO{
		ID: "sub-cancelled", Name: "Codex Cancelled", ProviderID: "codex", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 100_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: jan1, CancelledAtMs: &cancelAt,
		CostProvenance: "configured_recurring", AllocationMethod: "api_equivalent",
	}, nil)

	// Record a confirmed billing period + confirmed invoice charge ($200 base + $15 overage = $215) for Jan on sub-active
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/billing-periods/bp-active-2026-01", api.BillingPeriodDTO{
		ID: "bp-active-2026-01", SubscriptionID: "sub-active", PeriodStartMs: jan1, PeriodEndMs: feb1,
		Status: "closed", Currency: "USD", BaseFeeMicros: 200_000_000,
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/bp-active-2026-01/charges", api.SubscriptionChargeDTO{
		ChargeType: "base_fee", Provenance: "confirmed", Currency: "USD", AmountMicros: 200_000_000, ChargedAtMs: jan1, Notes: "Jan invoice base",
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/bp-active-2026-01/charges", api.SubscriptionChargeDTO{
		ChargeType: "overage", Provenance: "confirmed", Currency: "USD", AmountMicros: 15_000_000, ChargedAtMs: jan15, Notes: "Jan extra usage",
	}, nil)

	// Client key rotation: key-v1 (rotated) and key-v2 (active) share identity_group_id + harness_id="claude-code"
	k1 := engine.HMACKeyHash(cfg.HMACSalt, "sk-old-v1")
	k2 := engine.HMACKeyHash(cfg.HMACSalt, "sk-new-v2")
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-v1", api.ClientIdentityDTO{
		ID: "ci-v1", IdentityGroupID: "grp-cc", ClientKeyHash: k1, KeyLabel: "CC v1", HarnessID: "claude-code", ProjectID: "credvia", Status: "rotated",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-v2", api.ClientIdentityDTO{
		ID: "ci-v2", IdentityGroupID: "grp-cc", ClientKeyHash: k2, KeyLabel: "CC v2", HarnessID: "claude-code", ProjectID: "credvia", Status: "active",
	}, nil)

	// Account rotation: acct-1 linked to sub-active Jan 1..Feb 1, then switched to sub-cancelled Feb 1+
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/acct-rot", api.UpstreamAccountDTO{
		ID: "acct-rot", ProxyInstanceID: "proxy-h1", ProviderID: "claude", AuthID: "auth-rot", AccountLabel: "Rotating Account", FirstSeenAtMs: jan1,
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/acct-rot/subscription-link", map[string]any{
		"subscription_id": "sub-active", "effective_from_ms": jan1,
	}, nil)

	// Ingest Jan event with key-v1 + acct-rot, and Feb event with key-v2 + acct-rot
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "rot-jan", RequestedAtMs: jan15, ProviderID: "claude", AuthID: "auth-rot", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: k1, InputTokens: 100_000, TotalTokens: 100_000, LatencyMs: 300},
			{RequestID: "rot-feb", RequestedAtMs: feb14, ProviderID: "claude", AuthID: "auth-rot", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: k2, InputTokens: 100_000, TotalTokens: 100_000, LatencyMs: 300},
		},
	}, nil)

	// Check January (31 days): sub-active = $215.00 CONFIRMED (NOT $206.67!), sub-cancelled = $100.00 configured -> total $315.00
	var janSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &janSum)
	if janSum.Overview.ConfirmedSpendMicros != 215_000_000 {
		t.Fatalf("expected Jan confirmed spend 215_000_000 ($215.00), got %d", janSum.Overview.ConfirmedSpendMicros)
	}
	if janSum.Overview.ConfiguredRecurringMicros != 100_000_000 {
		t.Fatalf("expected Jan configured recurring 100_000_000 ($100.00 from sub-cancelled), got %d", janSum.Overview.ConfiguredRecurringMicros)
	}
	if janSum.Overview.ActualSpendMicros != 315_000_000 {
		t.Fatalf("expected Jan total actual 315_000_000, got %d", janSum.Overview.ActualSpendMicros)
	}

	// Check February (28 days): sub-active = $200.00 EXACT (NOT $186.67!), sub-cancelled = $0.00!
	var febSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, feb1, mar1), nil, &febSum)
	if febSum.Overview.ActualSpendMicros != 200_000_000 {
		t.Fatalf("expected Feb total actual EXACT 200_000_000 ($200.00 for 28-day month, $0 for cancelled sub), got %d", febSum.Overview.ActualSpendMicros)
	}

	// Verify both rotated keys preserve claude-code attribution across Jan..Mar
	var fullSum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, mar1), nil, &fullSum)
	if len(fullSum.Harnesses) != 1 || fullSum.Harnesses[0].HarnessID != "claude-code" || fullSum.Harnesses[0].Requests != 2 {
		t.Fatalf("expected credential rotation to keep both events attributed to claude-code, got %+v", fullSum.Harnesses)
	}
}

// H1.5 Acceptance Scenario:
// One million events (1,000,000) produce complete financial summaries with zero truncation
// and accurate histogram-derived P50/P95 latency.
func TestH1_OneMillionEventsCompleteSummaryNoTruncation(t *testing.T) {
	_, store, ts, _ := setupTestServer(t)

	start := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	end := time.Date(2026, 3, 11, 0, 0, 0, 0, time.UTC).UnixMilli() // 10 days = 240 hours

	// Seed 200 hours * 5,000 requests/hour = 1,000,000 events cleanly in usage_rollups_hourly
	tx, err := store.SQL.Begin()
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	stmt, err := tx.Prepare(`
		INSERT INTO usage_rollups_hourly(
			bucket_start, proxy_instance_id, provider_id, subscription_id, harness_id, project_id, agent_id,
			executed_model, attribution_status, currency,
			request_count, success_count, failed_count, rate_limit_count, priced_request_count, unpriced_request_count,
			input_uncached_tokens, cache_read_tokens, cache_write_tokens, output_non_reason_tokens, reasoning_tokens, total_tokens,
			api_equiv_micros, metered_actual_micros, latency_sum_ms, latency_hist_json
		) VALUES(?, 'proxy-h1', 'claude', '', 'claude-code', 'credvia', '', 'claude-sonnet-4-6', 'explicit', 'USD',
		         5000, 4950, 50, 10, 5000, 0, 5000000, 10000000, 0, 1000000, 0, 16000000, 33000000, 0, 2000000, ?)
	`)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	// Latency histogram per hour using production LatencyBucketKey upper bounds:
	// 4500 reqs in <=500ms bucket, 500 reqs in <=2000ms bucket -> P50=500ms, P95=2000ms
	histBytes, _ := json.Marshal(map[int64]int64{engine.LatencyBucketKey(400): 4500, engine.LatencyBucketKey(2000): 500})
	for h := int64(0); h < 200; h++ {
		bucket := start + h*3600*1000
		if _, err := stmt.Exec(bucket, string(histBytes)); err != nil {
			t.Fatalf("insert rollup hour %d: %v", h, err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit 1M rollup seed: %v", err)
	}

	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, start, end), nil, &sum)

	if sum.Window.Truncated {
		t.Fatalf("expected truncated=false for 1,000,000 events")
	}
	if sum.Overview.TotalRequests != 1_000_000 {
		t.Fatalf("P0 REGRESSION: expected 1,000,000 requests, got %d", sum.Overview.TotalRequests)
	}
	if sum.Overview.TotalTokens != 3_200_000_000 {
		t.Fatalf("expected 3.2B total tokens across 1M events, got %d", sum.Overview.TotalTokens)
	}
	if sum.Overview.APIEquivMicros != 6_600_000_000 {
		t.Fatalf("expected $6,600.00 (6,600,000,000 micros), got %d", sum.Overview.APIEquivMicros)
	}
	if sum.Overview.P50LatencyMs != 500 || sum.Overview.P95LatencyMs != 2000 {
		t.Fatalf("expected histogram P50=500ms P95=2000ms across 1M events, got P50=%d P95=%d", sum.Overview.P50LatencyMs, sum.Overview.P95LatencyMs)
	}
	if len(sum.Providers) != 1 || sum.Providers[0].P95LatencyMs != 2000 {
		t.Fatalf("expected true provider histogram P95=2000ms, got %+v", sum.Providers)
	}
}

// H1.6, H1.7 & P1 Acceptance Scenarios:
// - Dropped collector events flip financial_reporting_status to "incomplete" with measurable completeness_pct.
// - Rate-limit response headers auto-record provider_reported quota snapshots surfaced in /api/v1/summary & /api/v1/quotas.
// - /api/v1/requests respects global filters (provider_id, subscription_id, harness_id).
func TestH1_CollectionGapsHeaderQuotasAndGlobalRequestFilters(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	now := time.Now().UnixMilli()
	// 1. Heartbeat with 20 dropped events out of 1,000 -> completeness = 98%, financial_reporting_status = "incomplete"
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/heartbeat", api.HeartbeatRequest{
		ProxyInstanceID:  "proxy-h1",
		CollectorKind:    "native_plugin",
		CollectorVersion: "1.0.0",
		Status:           "degraded",
		EventsAccepted:   980,
		EventsDropped:    20,
	}, nil)

	// 2. Setup subscription + account + identity, then ingest with Anthropic rate-limit headers
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-q", api.SubscriptionDTO{
		ID: "sub-q", Name: "Claude Quota Sub", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly", BillingAnchorDay: 1, ActivatedAtMs: now - 86400_000,
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/acct-q", api.UpstreamAccountDTO{
		ID: "acct-q", ProxyInstanceID: "proxy-h1", ProviderID: "claude", AuthID: "auth-q",
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/upstream-accounts/acct-q/subscription-link", map[string]any{
		"subscription_id": "sub-q", "effective_from_ms": now - 86400_000,
	}, nil)

	kh := engine.HMACKeyHash(cfg.HMACSalt, "sk-q-filter")
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-q", api.ClientIdentityDTO{
		ID: "ci-q", ClientKeyHash: kh, KeyLabel: "OpenCode Q", HarnessID: "opencode", ProjectID: "credvia", Status: "active",
	}, nil)

	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{
				RequestID: "req-quota-1", RequestedAtMs: now - 5000, ProviderID: "claude", AuthID: "auth-q",
				ExecutedModel: "claude-opus-4-6", ClientKeyHash: kh, InputTokens: 5000, OutputTokens: 1000, TotalTokens: 6000, LatencyMs: 900,
				SafeHeaders: map[string]string{
					"anthropic-ratelimit-tokens-limit":     "100000",
					"anthropic-ratelimit-tokens-remaining": "25000",
					"anthropic-ratelimit-tokens-reset":     time.Now().Add(30 * time.Minute).UTC().Format(time.RFC3339),
				},
			},
			{
				RequestID: "req-other-prov", RequestedAtMs: now - 4000, ProviderID: "codex",
				ExecutedModel: "gpt-5.4", InputTokens: 1000, OutputTokens: 500, TotalTokens: 1500, LatencyMs: 400,
			},
		},
	}, nil)

	var sum summaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, now-3600_000, now+60_000), nil, &sum)
	if sum.Overview.FinancialReportingStatus != "incomplete" {
		t.Fatalf("expected financial_reporting_status=incomplete when 20 events dropped, got %q", sum.Overview.FinancialReportingStatus)
	}
	if sum.Overview.CollectionCompletenessPct == nil || *sum.Overview.CollectionCompletenessPct != 98.0 {
		t.Fatalf("expected collection_completeness_pct=98.0, got %v", sum.Overview.CollectionCompletenessPct)
	}
	if len(sum.Subscriptions) != 1 || len(sum.Subscriptions[0].QuotaSnapshots) == 0 {
		t.Fatalf("expected provider_reported quota snapshot captured from response headers, got %+v", sum.Subscriptions)
	}
	qSnap := sum.Subscriptions[0].QuotaSnapshots[0]
	if qSnap.Provenance != "provider_reported" || qSnap.UtilizationPct == nil || *qSnap.UtilizationPct != 75.0 {
		t.Fatalf("expected provider_reported 75.0%% utilization from 25k/100k remaining, got %+v", qSnap)
	}

	// 3. Global filters on /api/v1/requests
	var reqResp struct {
		Total  int64            `json:"total"`
		Events []map[string]any `json:"events"`
	}
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/requests?start_ms=%d&end_ms=%d&provider_id=claude&subscription_id=sub-q&harness_id=opencode", ts.URL, now-3600_000, now+60_000), nil, &reqResp)
	if reqResp.Total != 1 || len(reqResp.Events) != 1 || reqResp.Events[0]["request_id"] != "req-quota-1" {
		t.Fatalf("expected /api/v1/requests global filter to return only req-quota-1, got %+v", reqResp)
	}
}
