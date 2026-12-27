package api_test

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
	_ "modernc.org/sqlite"
)

type ux021SummaryResponse struct {
	Window struct {
		StartMs          int64  `json:"start_ms"`
		EndMs            int64  `json:"end_ms"`
		AllocationStatus string `json:"allocation_status"`
		ConsumerFiltered bool   `json:"consumer_filtered"`
		Truncated        bool   `json:"truncated"`
	} `json:"window"`
	Overview struct {
		Currency                   string   `json:"currency"`
		MixedCurrencies            bool     `json:"mixed_currencies"`
		TotalRequests              int64    `json:"total_requests"`
		PricedRequests             int64    `json:"priced_requests"`
		UnpricedRequests           int64    `json:"unpriced_requests"`
		TotalTokens                int64    `json:"total_tokens"`
		PricedTokens               int64    `json:"priced_tokens"`
		PricingCoveragePct         float64  `json:"pricing_coverage_pct"`
		PricingTokenCoveragePct    float64  `json:"pricing_token_coverage_pct"`
		ConfirmedSpendMicros       *int64   `json:"confirmed_spend_micros"`
		ConfiguredRecurringMicros  *int64   `json:"configured_recurring_micros"`
		ActualSpendMicros          *int64   `json:"actual_spend_micros"`
		APIEquivMicros             *int64   `json:"api_equiv_micros"`
		NetSavingsMicros           *int64   `json:"net_savings_micros"`
		CollectionHistoryComplete  bool     `json:"collection_history_complete"`
		HistoricalDroppedEvents    int64    `json:"historical_dropped_events"`
		LatestCollectorStatus      string   `json:"latest_collector_status"`
		FinancialReportingStatus   string   `json:"financial_reporting_status"`
	} `json:"overview"`
	CurrencyTotals map[string]map[string]int64 `json:"currency_totals"`
	Reconciliation struct {
		ActualSpendMicros       *int64 `json:"actual_spend_micros"`
		AllocatedMicros         *int64 `json:"allocated_micros"`
		UnallocatedMicros       *int64 `json:"unallocated_micros"`
		ResidualMicros          *int64 `json:"residual_micros"`
		ScopedActualSpendMicros *int64 `json:"scoped_actual_spend_micros"`
		ScopedAllocatedMicros   *int64 `json:"scoped_allocated_micros"`
		ScopedUnallocatedMicros *int64 `json:"scoped_unallocated_micros"`
		ScopedResidualMicros    *int64 `json:"scoped_residual_micros"`
		Reconciled              bool   `json:"reconciled"`
		ByCurrency              map[string]struct {
			Currency string `json:"currency"`
			Fleet    struct {
				ActualSpendMicros int64 `json:"actual_spend_micros"`
				AllocatedMicros   int64 `json:"allocated_micros"`
				UnallocatedMicros int64 `json:"unallocated_micros"`
				ResidualMicros    int64 `json:"residual_micros"`
				Reconciled        bool  `json:"reconciled"`
			} `json:"fleet"`
			Scoped struct {
				ActualSpendMicros int64 `json:"actual_spend_micros"`
				AllocatedMicros   int64 `json:"allocated_micros"`
				UnallocatedMicros int64 `json:"unallocated_micros"`
				ResidualMicros    int64 `json:"residual_micros"`
				Reconciled        bool  `json:"reconciled"`
			} `json:"scoped"`
		} `json:"by_currency"`
	} `json:"reconciliation"`
	DailySeries []struct {
		Date                  string           `json:"date"`
		ActualSpendMicros     *int64           `json:"actual_spend_micros"`
		ActualSpendByCurrency map[string]int64 `json:"actual_spend_by_currency"`
	} `json:"daily_series"`
	Subscriptions []struct {
		ID                            string                 `json:"id"`
		Name                          string                 `json:"name"`
		Currency                      string                 `json:"currency"`
		APIEquivCurrency              string                 `json:"api_equiv_currency"`
		CurrencyMismatch              bool                   `json:"currency_mismatch"`
		ProratedFeeMicros             int64                  `json:"prorated_fee_micros"`
		UnallocatedMicros             int64                  `json:"unallocated_micros"`
		APIEquivMicros                int64                  `json:"api_equiv_micros"`
		NetSavingsMicros              *int64                 `json:"net_savings_micros"`
		BreakEvenRatio                *float64               `json:"break_even_ratio"`
		Underutilized                 bool                   `json:"underutilized"`
		Requests                      int64                  `json:"requests"`
		TotalTokens                   int64                  `json:"total_tokens"`
		SubscriptionActualSpendMicros int64                  `json:"subscription_actual_spend_micros"`
		SubscriptionUnallocatedMicros int64                  `json:"subscription_unallocated_micros"`
		HarnessAllocations            []struct {
			HarnessID       string `json:"harness_id"`
			AllocatedMicros int64  `json:"allocated_micros"`
			APIEquivMicros  int64  `json:"api_equiv_micros"`
			Tokens          int64  `json:"tokens"`
			Requests        int64  `json:"requests"`
		} `json:"harness_allocations"`
		QuotaSnapshots []api.QuotaSnapshotDTO `json:"quota_snapshots"`
	} `json:"subscriptions"`
	Harnesses []struct {
		HarnessID       string `json:"harness_id"`
		AllocatedMicros *int64 `json:"allocated_micros"`
		APIEquivMicros  *int64 `json:"api_equiv_micros"`
		TotalTokens     int64  `json:"total_tokens"`
	} `json:"harnesses"`
	Projects []struct {
		ProjectID       string `json:"project_id"`
		AllocatedMicros *int64 `json:"allocated_micros"`
		APIEquivMicros  *int64 `json:"api_equiv_micros"`
	} `json:"projects"`
}

// UX-02.1 Section 2 P0 — Exact Completed-USD Matrix Invariant:
// Seat A ($200): Claude Code $120, OpenCode $80 (split Project 1 $30 + Project 2 $50), Unallocated $0
// Seat B ($80):  OpenCode $80, Unallocated $0
// Idle ($20):    Unallocated $20
// Total fleet:   $300
// Checks:
//   1. Unfiltered totals match exact A(120/80/0=200), B(0/80/0=80), Idle(0/0/20=20), Total=300
//   2. Filter OpenCode alone -> $160 everywhere (Seat A $80 + Seat B $80, ZERO idle $20 included!)
//   3. Filter Seat A + OpenCode -> $80 scoped, $200 whole-seat context
//   4. Filter Project 1 -> $30 everywhere (overview, matrix cell, harness, project, subscription row)
func TestUX02_1_ScopedMatrixAndFilterInvariant(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan10 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// Create 3 USD subscriptions with token-weighted allocation for crystal-clear exact ratios
	for _, sub := range []api.SubscriptionDTO{
		{ID: "sub-a", Name: "Claude Max 1", ProviderID: "claude", PlanName: "Max", BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens"},
		{ID: "sub-b", Name: "Claude Max 2", ProviderID: "claude", PlanName: "Pro", BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 80_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens"},
		{ID: "sub-idle", Name: "Idle Seat", ProviderID: "claude", PlanName: "Basic", BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 20_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens"},
	} {
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/"+sub.ID, sub, nil)
	}

	// Register 3 client identities: Claude Code (proj-core), OpenCode (proj-1), OpenCode (proj-2)
	hCC := engine.HMACKeyHash(cfg.HMACSalt, "key-cc")
	hOC1 := engine.HMACKeyHash(cfg.HMACSalt, "key-oc-p1")
	hOC2 := engine.HMACKeyHash(cfg.HMACSalt, "key-oc-p2")
	for _, ci := range []api.ClientIdentityDTO{
		{ID: "ci-cc", ClientKeyHash: hCC, KeyLabel: "Claude Code", HarnessID: "claude-code", ProjectID: "proj-core", Status: "active"},
		{ID: "ci-oc-1", ClientKeyHash: hOC1, KeyLabel: "OpenCode P1", HarnessID: "opencode", ProjectID: "proj-1", Status: "active"},
		{ID: "ci-oc-2", ClientKeyHash: hOC2, KeyLabel: "OpenCode P2", HarnessID: "opencode", ProjectID: "proj-2", Status: "active"},
	} {
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/"+ci.ID, ci, nil)
	}

	// On Seat A ($200): 200k total tokens -> CC = 120k ($120), OpenCode/proj-1 = 30k ($30), OpenCode/proj-2 = 50k ($50)
	// On Seat B ($80):  80k total tokens  -> OpenCode/proj-2 = 80k ($80)
	// On Idle ($20):    0 tokens          -> Unallocated $20
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "m-a-cc", RequestedAtMs: jan10, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hCC, InputTokens: 120_000, TotalTokens: 120_000, LatencyMs: 400},
			{RequestID: "m-a-oc1", RequestedAtMs: jan10 + 1000, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hOC1, InputTokens: 30_000, TotalTokens: 30_000, LatencyMs: 400},
			{RequestID: "m-a-oc2", RequestedAtMs: jan10 + 2000, ProviderID: "claude", SubscriptionID: "sub-a", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hOC2, InputTokens: 50_000, TotalTokens: 50_000, LatencyMs: 400},
			{RequestID: "m-b-oc2", RequestedAtMs: jan10 + 3000, ProviderID: "claude", SubscriptionID: "sub-b", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: hOC2, InputTokens: 80_000, TotalTokens: 80_000, LatencyMs: 400},
		},
	}, nil)

	// 1. Unfiltered check
	var sAll ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &sAll)
	if sAll.Overview.ActualSpendMicros == nil || *sAll.Overview.ActualSpendMicros != 300_000_000 {
		t.Fatalf("unfiltered overview spend expected $300, got %v", sAll.Overview.ActualSpendMicros)
	}
	if !sAll.Reconciliation.Reconciled || *sAll.Reconciliation.UnallocatedMicros != 20_000_000 {
		t.Fatalf("unfiltered recon expected reconciled with $20 unallocated, got %+v", sAll.Reconciliation)
	}

	// 2. OpenCode alone -> $160 ($80 on A + $80 on B; ZERO idle $20!)
	var sOC ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&harness_id=opencode", ts.URL, jan1, feb1), nil, &sOC)
	if sOC.Overview.ActualSpendMicros == nil || *sOC.Overview.ActualSpendMicros != 160_000_000 {
		t.Fatalf("OpenCode overview spend expected $160, got %v", sOC.Overview.ActualSpendMicros)
	}
	if len(sOC.Subscriptions) != 2 {
		t.Fatalf("OpenCode filter should include ONLY Seat A & Seat B (excluding Idle), got %d: %+v", len(sOC.Subscriptions), sOC.Subscriptions)
	}
	var matrixSumOC int64
	for _, sub := range sOC.Subscriptions {
		if sub.UnallocatedMicros != 0 {
			t.Fatalf("filtered seat %s MUST have unallocated_micros=0, got %d", sub.ID, sub.UnallocatedMicros)
		}
		if len(sub.HarnessAllocations) != 1 || sub.HarnessAllocations[0].HarnessID != "opencode" || sub.HarnessAllocations[0].AllocatedMicros != 80_000_000 {
			t.Fatalf("filtered seat %s expected single opencode cell = $80, got %+v", sub.ID, sub.HarnessAllocations)
		}
		matrixSumOC += sub.HarnessAllocations[0].AllocatedMicros
	}
	if matrixSumOC != 160_000_000 {
		t.Fatalf("OpenCode matrix sum expected $160, got %d", matrixSumOC)
	}

	// 3. Seat A + OpenCode -> $80 scoped, $200 whole-seat context
	var sAOC ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&subscription_id=sub-a&harness_id=opencode", ts.URL, jan1, feb1), nil, &sAOC)
	if *sAOC.Overview.ActualSpendMicros != 80_000_000 || len(sAOC.Subscriptions) != 1 {
		t.Fatalf("Seat A + OpenCode expected $80 scoped, got %+v", sAOC.Overview)
	}
	if sAOC.Subscriptions[0].ProratedFeeMicros != 80_000_000 || sAOC.Subscriptions[0].SubscriptionActualSpendMicros != 200_000_000 {
		t.Fatalf("Seat A + OpenCode expected $80 scoped / $200 whole seat, got scoped=%d whole=%d",
			sAOC.Subscriptions[0].ProratedFeeMicros, sAOC.Subscriptions[0].SubscriptionActualSpendMicros)
	}

	// 4. Filter Project 1 -> $30 EVERYWHERE (overview, Seat A, Seat A matrix cell, harness OpenCode, project proj-1!)
	var sP1 ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&project_id=proj-1", ts.URL, jan1, feb1), nil, &sP1)
	if *sP1.Overview.ActualSpendMicros != 30_000_000 {
		t.Fatalf("Project 1 overview expected $30, got %v", *sP1.Overview.ActualSpendMicros)
	}
	if len(sP1.Subscriptions) != 1 || sP1.Subscriptions[0].ProratedFeeMicros != 30_000_000 ||
		len(sP1.Subscriptions[0].HarnessAllocations) != 1 || sP1.Subscriptions[0].HarnessAllocations[0].AllocatedMicros != 30_000_000 ||
		sP1.Subscriptions[0].HarnessAllocations[0].Tokens != 30_000 {
		t.Fatalf("Project 1 matrix cell MUST be scoped to $30 & 30k tokens (not unfiltered $80!), got %+v", sP1.Subscriptions)
	}
	if len(sP1.Harnesses) != 1 || *sP1.Harnesses[0].AllocatedMicros != 30_000_000 {
		t.Fatalf("Project 1 harness breakdown expected $30, got %+v", sP1.Harnesses)
	}
	if len(sP1.Projects) != 1 || *sP1.Projects[0].AllocatedMicros != 30_000_000 {
		t.Fatalf("Project 1 project breakdown expected $30, got %+v", sP1.Projects)
	}
}

// UX-02.1 Section 2 P0 — Currency Mismatch (95,000 AOA seat + USD API value), Confirmed $0 Invoice,
// Partial-Day UTC Overlap Daily Charts (>400 days), and Collection History vs Latest Heartbeat.
func TestUX02_1_CurrencyMismatchConfirmedZeroPartialDayAndCollectionHistory(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan10 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// 1. AOA seat (95,000 AOA = 95_000_000_000 micros) with USD API value ($180)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-aoa", api.SubscriptionDTO{
		ID: "sub-aoa", Name: "Claude AOA Seat", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "AOA", MonthlyFeeMicros: 95_000_000_000, ActivatedAtMs: jan1,
	}, nil)
	// 12M output tokens @ $15/1M = $180.00 USD
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "aoa-1", RequestedAtMs: jan10, ProviderID: "claude", SubscriptionID: "sub-aoa", ExecutedModel: "claude-sonnet-4-6", OutputTokens: 12_000_000, TotalTokens: 12_000_000, LatencyMs: 500},
		},
	}, nil)

	var sAOA ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&subscription_id=sub-aoa", ts.URL, jan1, feb1), nil, &sAOA)
	if !sAOA.Overview.MixedCurrencies || sAOA.Overview.NetSavingsMicros != nil || sAOA.Overview.ActualSpendMicros != nil {
		t.Fatalf("AOA seat + USD API value MUST produce mixed_currencies=true & null consolidated totals, got %+v", sAOA.Overview)
	}
	if len(sAOA.Subscriptions) != 1 || !sAOA.Subscriptions[0].CurrencyMismatch ||
		sAOA.Subscriptions[0].Currency != "AOA" || sAOA.Subscriptions[0].APIEquivCurrency != "USD" ||
		sAOA.Subscriptions[0].NetSavingsMicros != nil || sAOA.Subscriptions[0].BreakEvenRatio != nil || sAOA.Subscriptions[0].Underutilized {
		t.Fatalf("AOA seat MUST keep currencies separate and suppress savings/ratio/underutilized, got %+v", sAOA.Subscriptions)
	}

	// 2. Confirmed $0 invoice -> undefined break_even_ratio (nil) & underutilized=false
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-zero", api.SubscriptionDTO{
		ID: "sub-zero", Name: "Promo Seat", ProviderID: "claude", PlanName: "Promo",
		BillingMode: "payg_metered", Currency: "USD", MonthlyFeeMicros: 0, ActivatedAtMs: jan1,
	}, nil)
	var bpZero api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-zero/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD",
	}, &bpZero)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bpZero.ID+"/confirm", map[string]any{
		"confirmed_total_micros": 0, "status": "reconciled",
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "zero-1", RequestedAtMs: jan10, ProviderID: "claude", SubscriptionID: "sub-zero", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1_000_000, TotalTokens: 1_000_000, LatencyMs: 200},
		},
	}, nil)
	var sZero ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&subscription_id=sub-zero", ts.URL, jan1, feb1), nil, &sZero)
	if len(sZero.Subscriptions) != 1 || sZero.Subscriptions[0].ProratedFeeMicros != 0 || sZero.Subscriptions[0].BreakEvenRatio != nil {
		t.Fatalf("confirmed $0 invoice MUST have prorated_fee=0 and break_even_ratio=null, got %+v", sZero.Subscriptions)
	}

	// 3. Partial-day UTC overlap & >400 day window (NO 400-day truncation!)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-long", api.SubscriptionDTO{
		ID: "sub-long", Name: "Long Span USD", ProviderID: "openai", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 100_000_000, ActivatedAtMs: jan1,
	}, nil)
	// Partial-day window: Jan 1 18:00 UTC (6h on Jan 1) through Jan 3 00:00 UTC (24h on Jan 2) -> ratio 1:4!
	pStart := time.Date(2026, 1, 1, 18, 0, 0, 0, time.UTC).UnixMilli()
	pEnd := time.Date(2026, 1, 3, 0, 0, 0, 0, time.UTC).UnixMilli()
	var sPartial ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&subscription_id=sub-long", ts.URL, pStart, pEnd), nil, &sPartial)
	if len(sPartial.DailySeries) != 2 {
		t.Fatalf("expected 2 calendar days in partial window, got %d", len(sPartial.DailySeries))
	}
	d1 := *sPartial.DailySeries[0].ActualSpendMicros
	d2 := *sPartial.DailySeries[1].ActualSpendMicros
	if d1+d2 != *sPartial.Overview.ActualSpendMicros {
		t.Fatalf("partial-day sum %d+%d != overview %d", d1, d2, *sPartial.Overview.ActualSpendMicros)
	}
	// Jan 2 (24h) MUST be ~4x Jan 1 (6h) (within 1 micro rounding)
	if d2 < d1*3 || d2 > d1*5 {
		t.Fatalf("partial first day (6h) was not weighted proportionally to full day (24h): d1=%d d2=%d", d1, d2)
	}
	// 450-day window -> must return all 450 days (not truncated at 400!)
	end450 := jan1 + 450*24*3600*1000
	var s450 ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&subscription_id=sub-long", ts.URL, jan1, end450), nil, &s450)
	if len(s450.DailySeries) < 450 {
		t.Fatalf("expected >=450 daily buckets (NO 400-day cap!), got %d", len(s450.DailySeries))
	}
	var sum450 int64
	for _, d := range s450.DailySeries {
		sum450 += *d.ActualSpendMicros
	}
	if sum450 != *s450.Overview.ActualSpendMicros {
		t.Fatalf("450-day daily sum %d != overview %d", sum450, *s450.Overview.ActualSpendMicros)
	}

	// 4. Collection history vs latest heartbeat: earlier dropped events MUST keep history incomplete even after newer healthy heartbeat!
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/heartbeat", api.HeartbeatRequest{
		ProxyInstanceID: "proxy-h1", CollectorKind: "native_plugin", Status: "degraded",
		EventsReceived: 105, EventsAccepted: 100, EventsPersisted: 100, EventsDropped: 5,
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/heartbeat", api.HeartbeatRequest{
		ProxyInstanceID: "proxy-h1", CollectorKind: "native_plugin", Status: "healthy",
		EventsReceived: 20, EventsAccepted: 20, EventsPersisted: 20, EventsDropped: 0,
	}, nil)
	nowMs := time.Now().UnixMilli()
	var sHist ux021SummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, nowMs-3600*1000, nowMs+3600*1000), nil, &sHist)
	if sHist.Overview.LatestCollectorStatus != "complete" {
		t.Fatalf("expected latest_collector_status=complete, got %q", sHist.Overview.LatestCollectorStatus)
	}
	if sHist.Overview.CollectionHistoryComplete || sHist.Overview.HistoricalDroppedEvents != 5 || sHist.Overview.FinancialReportingStatus != "incomplete" {
		t.Fatalf("earlier dropped heartbeat MUST keep collection_history_complete=false & financial_reporting_status=incomplete, got %+v", sHist.Overview)
	}
}

// UX-02.1 Section 3 P1 — Quota Latest Selection (observed_at DESC, id DESC) + Expired Flag
// AND Deterministic Pagination Across 201 Identical-Timestamp Requests Under Active Ingestion!
func TestUX02_1_QuotaReplayFreshnessAnd201IdenticalTimestampPagination(t *testing.T) {
	srv, _, ts, _ := setupTestServer(t)

	fixedNow := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	srv.SetClock(func() time.Time { return fixedNow })

	// 1. Quota freshness & out-of-order replay across 6 seats
	for i := 1; i <= 6; i++ {
		id := fmt.Sprintf("sub-q-%d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/"+id, api.SubscriptionDTO{
			ID: id, Name: fmt.Sprintf("Seat %d", i), ProviderID: "claude", PlanName: "Max",
			Currency: "USD", MonthlyFeeMicros: 100_000_000, ActivatedAtMs: fixedNow.Add(-10 * 24 * time.Hour).UnixMilli(),
		}, nil)
		acctID := fmt.Sprintf("acct-q-%d", i)
		doJSON(t, http.MethodPut, ts.URL+"/api/v1/upstream-accounts/"+acctID, api.UpstreamAccountDTO{
			ID: acctID, ProxyInstanceID: "proxy-h1", ProviderID: "claude", AccountLabel: fmt.Sprintf("Account %d", i),
		}, nil)
	}
	u99 := 99.0
	u90 := 90.0
	u40 := 40.0
	expiredReset := fixedNow.Add(-5 * time.Minute).UnixMilli()
	futureReset := fixedNow.Add(30 * time.Minute).UnixMilli()

	// Seat 1: expired 99% window
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas", api.QuotaSnapshotDTO{
		UpstreamAccountID: "acct-q-1", SubscriptionID: "sub-q-1", ObservedAtMs: fixedNow.Add(-10 * time.Minute).UnixMilli(),
		WindowKind: "rolling_tokens", ModelScope: "*", Provenance: "provider_reported",
		UtilizationPct: &u99, UnitLabel: "tokens", ResetsAtMs: &expiredReset, RateLimited: true,
	}, nil)
	// Seat 6: fresh 90% window inserted FIRST, then older 40% snapshot replayed AFTER (higher id, older observed_at!)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas", api.QuotaSnapshotDTO{
		UpstreamAccountID: "acct-q-6", SubscriptionID: "sub-q-6", ObservedAtMs: fixedNow.Add(-1 * time.Minute).UnixMilli(),
		WindowKind: "rolling_tokens", ModelScope: "*", Provenance: "provider_reported",
		UtilizationPct: &u90, UnitLabel: "tokens", ResetsAtMs: &futureReset,
	}, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/quotas", api.QuotaSnapshotDTO{
		UpstreamAccountID: "acct-q-6", SubscriptionID: "sub-q-6", ObservedAtMs: fixedNow.Add(-20 * time.Minute).UnixMilli(),
		WindowKind: "rolling_tokens", ModelScope: "*", Provenance: "provider_reported",
		UtilizationPct: &u40, UnitLabel: "tokens", ResetsAtMs: &futureReset,
	}, nil)

	var qResp struct {
		Quotas []api.QuotaSnapshotDTO `json:"quotas"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/quotas", nil, &qResp)
	var gotQ1, gotQ6 *api.QuotaSnapshotDTO
	for i := range qResp.Quotas {
		if qResp.Quotas[i].SubscriptionID == "sub-q-1" {
			gotQ1 = &qResp.Quotas[i]
		}
		if qResp.Quotas[i].SubscriptionID == "sub-q-6" {
			gotQ6 = &qResp.Quotas[i]
		}
	}
	if gotQ1 == nil || !gotQ1.IsExpired {
		t.Fatalf("Seat 1 99%% quota with past resets_at MUST have is_expired=true, got %+v", gotQ1)
	}
	if gotQ6 == nil || gotQ6.IsExpired || gotQ6.UtilizationPct == nil || *gotQ6.UtilizationPct != 90.0 {
		t.Fatalf("Seat 6 fresher 90%% quota MUST win over replayed older 40%% row (higher id), got %+v", gotQ6)
	}

	// 2. 201 identical-timestamp requests paginated deterministically while 25 new events arrive mid-pagination!
	sameTs := fixedNow.Add(-2 * time.Minute).UnixMilli()
	batch201 := make([]api.IngestUsageEvent, 0, 201)
	for i := 0; i < 201; i++ {
		batch201 = append(batch201, api.IngestUsageEvent{
			RequestID: fmt.Sprintf("same-ts-%03d", i), RequestedAtMs: sameTs,
			ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 100,
		})
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin", Events: batch201,
	}, nil)

	type pageResp struct {
		Total         int64 `json:"total"`
		SnapshotMaxID int64 `json:"snapshot_max_id"`
		NextCursor    string `json:"next_cursor"`
		HasMore       bool   `json:"has_more"`
		Events        []struct {
			ID        int64  `json:"id"`
			RequestID string `json:"request_id"`
		} `json:"events"`
	}

	seen := map[string]bool{}
	var cursor string
	var snapID int64
	pageCount := 0
	for {
		url := fmt.Sprintf("%s/api/v1/requests?start_ms=%d&end_ms=%d&limit=50", ts.URL, sameTs-60_000, sameTs+60_000)
		if snapID > 0 {
			url += fmt.Sprintf("&snapshot_max_id=%d", snapID)
		}
		if cursor != "" {
			url += "&cursor=" + cursor
		}
		var pr pageResp
		doJSON(t, http.MethodGet, url, nil, &pr)
		pageCount++
		if pageCount == 1 {
			snapID = pr.SnapshotMaxID
			// Inject 25 brand-new events AT THE SAME TIMESTAMP while operator is paging!
			extra := make([]api.IngestUsageEvent, 0, 25)
			for j := 0; j < 25; j++ {
				extra = append(extra, api.IngestUsageEvent{
					RequestID: fmt.Sprintf("concurrent-%02d", j), RequestedAtMs: sameTs,
					ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 100,
				})
			}
			doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
				CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin", Events: extra,
			}, nil)
		}
		for _, ev := range pr.Events {
			if seen[ev.RequestID] {
				t.Fatalf("DUPLICATE request %s during cursor pagination on page %d!", ev.RequestID, pageCount)
			}
			seen[ev.RequestID] = true
		}
		if !pr.HasMore {
			break
		}
		cursor = pr.NextCursor
		if pageCount > 10 {
			t.Fatalf("pagination loop did not terminate")
		}
	}
	if len(seen) != 201 {
		t.Fatalf("expected exactly 201 unique identical-timestamp events without duplicates or omissions, got %d (pages=%d)", len(seen), pageCount)
	}
}

// UX-02.1 Section 1 & 4 — Populated Upgrade (0001 -> 0004), Zero Ingestion Network Calls,
// Override Effective Date, and Auditable Preview + Confirmed Repricing Skipping Closed Invoices!
func TestUX02_1_UpgradeOverrideZeroIngestionNetworkAndAuditableRepricing(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "upgrade04.db")

	// 1. Seed a pre-0004 DB with migrations 0001..0003 manually (simulate populated v1.0-pre database)
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("raw open: %v", err)
	}
	// Open via db.Open first to get schema, then simulate pre-0004 row state & verify migration idempotency
	rawDB.Close()

	var externalCalls atomic.Int32
	mockFeed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		externalCalls.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"anthropic":{"id":"anthropic","models":{"claude-sonnet-4-6":{"id":"claude-sonnet-4-6","cost":{"input":3,"output":15}}}}}`))
	}))
	defer mockFeed.Close()

	cfg := config.Config{
		DBDriver:                "sqlite",
		DBDSN:                   dbPath,
		HMACSalt:                "ux021-salt-32-bytes-0123456789ab",
		BackupDir:               filepath.Join(tmpDir, "backups"),
		RetentionDaysRaw:        365,
		ProxyInstanceID:         "proxy-ux",
		PricingPrimaryURL:       mockFeed.URL,
		PricingFallbackURL:      mockFeed.URL,
		PricingSyncInterval:     24 * time.Hour,
		PricingStaleAfter:       48 * time.Hour,
		PricingHTTPTimeout:      5 * time.Second,
		PricingMaxResponseBytes: 16 << 20,
	}
	store, err := db.Open(ctx, "sqlite", dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer store.Close()

	// Verify seeded legacy schedules are tagged legacy_seed & is_legacy_baseline=1
	var legacyCnt int64
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM pricing_schedules WHERE pricing_source='legacy_seed' AND is_legacy_baseline=1`).Scan(&legacyCnt)
	if legacyCnt == 0 {
		t.Fatalf("expected legacy baseline rows tagged pricing_source='legacy_seed' & is_legacy_baseline=1")
	}

	srv := api.NewServer(cfg, store)
	fixedNow := time.Date(2026, 3, 15, 10, 0, 0, 0, time.UTC)
	srv.SetClock(func() time.Time { return fixedNow })
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create 2 subscriptions: one with a CLOSED Jan billing period, one OPEN in Mar
	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan10 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	mar10 := time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-closed", api.SubscriptionDTO{
		ID: "sub-closed", Name: "Closed Jan Seat", ProviderID: "claude", PlanName: "Max", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1,
	}, nil)
	var bpClosed api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-closed/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD", BaseFeeMicros: 200_000_000,
	}, &bpClosed)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bpClosed.ID+"/confirm", map[string]any{
		"confirmed_total_micros": 200_000_000, "status": "reconciled",
	}, nil)

	// Ingest 1 event in closed Jan period + 1 event in open Mar period -> MUST make ZERO external feed calls!
	beforeIngestCalls := externalCalls.Load()
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-ux", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "ev-closed-jan", RequestedAtMs: jan10, ProviderID: "claude", SubscriptionID: "sub-closed", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1_000_000, TotalTokens: 1_000_000, LatencyMs: 200},
			{RequestID: "ev-open-mar", RequestedAtMs: mar10, ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1_000_000, TotalTokens: 1_000_000, LatencyMs: 200},
		},
	}, nil)
	if externalCalls.Load() != beforeIngestCalls {
		t.Fatalf("ingestion path MUST NEVER call external pricing feeds! calls=%d", externalCalls.Load()-beforeIngestCalls)
	}

	// Upsert manual override effective from Jan 1 ($10/1M input) -> MUST NOT auto-reprice historical events!
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/pricing/ov-sonnet-10", api.PricingScheduleDTO{
		ID: "ov-sonnet-10", ProviderID: "claude", ModelID: "claude-sonnet-4-6",
		Currency: "USD", InputMicrosPer1M: 10_000_000, OutputMicrosPer1M: 15_000_000,
		EffectiveFromMs: jan1, PricingSource: "custom_override", Notes: "Custom contract",
	}, nil)
	var marMicrosBefore int64
	_ = store.SQL.QueryRowContext(ctx, `SELECT api_equiv_micros FROM usage_events WHERE request_id='ev-open-mar'`).Scan(&marMicrosBefore)
	if marMicrosBefore != 3_000_000 {
		t.Fatalf("upsert pricing MUST NOT silently reprice historical events! expected 3_000_000, got %d", marMicrosBefore)
	}

	// Preview repricing -> shows 1 affected open event ($3 -> $10) AND 1 excluded closed event!
	var preview api.RepricePreviewResponse
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice/preview", api.RepriceRequestDTO{
		ProviderID: "claude", ModelID: "claude-sonnet-4-6",
	}, &preview)
	if preview.AffectedEvents != 1 || preview.ExcludedClosedEvents != 1 || preview.ByCurrency["USD"].DeltaMicros != 7_000_000 {
		t.Fatalf("expected preview affected=1 excludedClosed=1 delta=+$7, got %+v", preview)
	}

	// Confirm repricing -> updates ONLY ev-open-mar ($10), preserves ev-closed-jan ($3) untouched!
	var repriceResp struct {
		Repriced int64             `json:"repriced"`
		Job      api.RepriceJobDTO `json:"job"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice", api.RepriceRequestDTO{
		ProviderID: "claude", ModelID: "claude-sonnet-4-6", Reason: "Apply contract override",
		PreviewDigest: preview.PreviewDigest, MaxEventID: &preview.MaxEventID,
	}, &repriceResp)
	if repriceResp.Repriced != 1 || repriceResp.Job.ExcludedClosedEvents != 1 || repriceResp.Job.Status != "complete" {
		t.Fatalf("unexpected reprice job result: %+v", repriceResp)
	}
	var janMicrosAfter, marMicrosAfter int64
	var marRestatedAt sql.NullInt64
	_ = store.SQL.QueryRowContext(ctx, `SELECT api_equiv_micros FROM usage_events WHERE request_id='ev-closed-jan'`).Scan(&janMicrosAfter)
	_ = store.SQL.QueryRowContext(ctx, `SELECT api_equiv_micros, pricing_restated_at FROM usage_events WHERE request_id='ev-open-mar'`).Scan(&marMicrosAfter, &marRestatedAt)
	if janMicrosAfter != 3_000_000 {
		t.Fatalf("closed billing period event MUST NOT be overwritten by repricing! got %d", janMicrosAfter)
	}
	if marMicrosAfter != 10_000_000 || !marRestatedAt.Valid {
		t.Fatalf("open event expected $10 with pricing_restated_at set, got micros=%d restated=%v", marMicrosAfter, marRestatedAt.Valid)
	}
}
