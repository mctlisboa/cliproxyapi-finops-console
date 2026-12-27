package api_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

type nullableSummaryResponse struct {
	Window struct {
		AllocationStatus string `json:"allocation_status"`
		ConsumerFiltered bool   `json:"consumer_filtered"`
		Truncated        bool   `json:"truncated"`
	} `json:"window"`
	Overview struct {
		Currency                  string `json:"currency"`
		MixedCurrencies           bool   `json:"mixed_currencies"`
		TotalRequests             int64  `json:"total_requests"`
		TotalTokens               int64  `json:"total_tokens"`
		ConfirmedSpendMicros      *int64 `json:"confirmed_spend_micros"`
		ConfiguredRecurringMicros *int64 `json:"configured_recurring_micros"`
		EstimatedPaygMicros       *int64 `json:"estimated_payg_micros"`
		ActualSpendMicros         *int64 `json:"actual_spend_micros"`
		APIEquivMicros            *int64 `json:"api_equiv_micros"`
		NetSavingsMicros          *int64 `json:"net_savings_micros"`
	} `json:"overview"`
	CurrencyTotals map[string]map[string]int64 `json:"currency_totals"`
	Reconciliation struct {
		ActualSpendMicros *int64 `json:"actual_spend_micros"`
		AllocatedMicros   *int64 `json:"allocated_micros"`
		UnallocatedMicros *int64 `json:"unallocated_micros"`
		ResidualMicros    *int64 `json:"residual_micros"`
		Reconciled        bool   `json:"reconciled"`
	} `json:"reconciliation"`
	Subscriptions []struct {
		ID                            string `json:"id"`
		Currency                      string `json:"currency"`
		AllocationStatus              string `json:"allocation_status"`
		ProratedFeeMicros             int64  `json:"prorated_fee_micros"`
		APIEquivMicros                int64  `json:"api_equiv_micros"`
		NetSavingsMicros              int64  `json:"net_savings_micros"`
		Requests                      int64  `json:"requests"`
		TotalTokens                   int64  `json:"total_tokens"`
		SubscriptionActualSpendMicros int64  `json:"subscription_actual_spend_micros"`
		SubscriptionAPIEquivMicros    int64  `json:"subscription_api_equiv_micros"`
		SubscriptionTotalRequests     int64  `json:"subscription_total_requests"`
		SubscriptionTotalTokens       int64  `json:"subscription_total_tokens"`
	} `json:"subscriptions"`
}

// P0.1 & P0.3 Acceptance Scenario:
// Record initial itemized charge ($10) -> confirm final invoice ($200 -> persists +$190 reconciliation_adjustment)
// -> append additional overage ($15) -> MUST yield $215.00 (NOT $25.00!), idempotent on retry,
// AND reject charges in incompatible currency with HTTP 400!
func TestH1_2_InvoiceReconciliationDifferencePreservedAndChargeCurrencyValidated(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan15 := time.Date(2026, 1, 15, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-recon", api.SubscriptionDTO{
		ID: "sub-recon", Name: "Claude Recon", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1,
	}, nil)

	var bp api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-recon/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD", BaseFeeMicros: 200_000_000,
	}, &bp)

	// 1. Initial itemized charge = $10
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", api.SubscriptionChargeDTO{
		ID: "chg-init-10", ChargeType: "overage", Provenance: "confirmed", Currency: "USD", AmountMicros: 10_000_000, ChargedAtMs: jan1, Notes: "Initial itemized charge",
	}, nil)

	// 2. Confirm final invoice total = $200 -> MUST insert +$190 reconciliation_adjustment!
	var confOut struct {
		ConfirmedTotalMicros     int64  `json:"confirmed_total_micros"`
		ReconciliationDiffMicros int64  `json:"reconciliation_diff_micros"`
		ReconciliationChargeID   string `json:"reconciliation_charge_id"`
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/confirm", map[string]any{
		"confirmed_total_micros": 200_000_000, "status": "reconciled",
	}, &confOut)
	if confOut.ReconciliationDiffMicros != 190_000_000 || confOut.ReconciliationChargeID == "" {
		t.Fatalf("expected +$190 reconciliation adjustment entry, got %+v", confOut)
	}

	// 3. Append additional $15 overage (with stable idempotency ID + retry!)
	overage := api.SubscriptionChargeDTO{
		ID: "chg-ovg-15-stable", ChargeType: "overage", Provenance: "confirmed", Currency: "USD", AmountMicros: 15_000_000, ChargedAtMs: jan15, Notes: "Subsequent overage",
	}
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", overage, nil)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", overage, nil) // retry!

	// 4. Verify ledger entries sum cleanly to $215.00 ($10 + $190 + $15)!
	var chargesResp struct {
		Charges []api.SubscriptionChargeDTO `json:"charges"`
	}
	doJSON(t, http.MethodGet, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", nil, &chargesResp)
	if len(chargesResp.Charges) != 3 {
		t.Fatalf("expected exactly 3 ledger entries ($10, $190 recon, $15 overage), got %d: %+v", len(chargesResp.Charges), chargesResp.Charges)
	}

	var sum nullableSummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &sum)
	if sum.Overview.ConfirmedSpendMicros == nil || *sum.Overview.ConfirmedSpendMicros != 215_000_000 {
		t.Fatalf("P0.1 REGRESSION: expected $215.00 (215_000_000) confirmed spend, got %v", sum.Overview.ConfirmedSpendMicros)
	}

	// 5. Incompatible currency charge (EUR onto USD billing period) MUST be rejected with HTTP 400!
	if status := doRawStatus(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bp.ID+"/charges", api.SubscriptionChargeDTO{
		ID: "chg-bad-eur", ChargeType: "overage", Provenance: "confirmed", Currency: "EUR", AmountMicros: 5_000_000,
	}); status != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for EUR charge on USD billing period, got %d", status)
	}
}

// P0.2 Acceptance Scenario:
// Retention aligned to complete UTC hourly buckets NEVER partially prunes an hour!
// Old (09:15), Req A (10:10), Req B (10:50) -> PruneRetentionBefore(10:30) aligns to 10:00 UTC ->
// 09:00 rollup preserved (1 req) AND 10:00 rollup retains BOTH Req A & Req B (2 reqs) after rebuild!
func TestH1_2_RetentionAlignedToCompleteHourlyBucketsPreservesBoundaryEvents(t *testing.T) {
	_, store, ts, _ := setupTestServer(t)

	h09 := time.Date(2026, 2, 10, 9, 0, 0, 0, time.UTC).UnixMilli()
	t0915 := time.Date(2026, 2, 10, 9, 15, 0, 0, time.UTC).UnixMilli()
	t1010 := time.Date(2026, 2, 10, 10, 10, 0, 0, time.UTC).UnixMilli()
	t1030 := time.Date(2026, 2, 10, 10, 30, 0, 0, time.UTC).UnixMilli()
	t1050 := time.Date(2026, 2, 10, 10, 50, 0, 0, time.UTC).UnixMilli()
	h11 := time.Date(2026, 2, 10, 11, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-ret", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "ret-0915", RequestedAtMs: t0915, ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 300},
			{RequestID: "ret-1010", RequestedAtMs: t1010, ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 300},
			{RequestID: "ret-1050", RequestedAtMs: t1050, ProviderID: "claude", ExecutedModel: "claude-sonnet-4-6", InputTokens: 1000, TotalTokens: 1000, LatencyMs: 300},
		},
	}, nil)

	// Prune with mid-hour cutoff 10:30 -> MUST align down to 10:00 UTC (deletes ONLY 09:15; keeps 10:10 & 10:50!)
	deleted, err := store.PruneRetentionBefore(context.Background(), t1030)
	if err != nil {
		t.Fatalf("PruneRetentionBefore: %v", err)
	}
	if deleted != 1 {
		t.Fatalf("P0.2 REGRESSION: expected exactly 1 deleted event (09:15), got %d", deleted)
	}

	// Trigger rollup rebuild via preview + reprice -> 09:00 preserved (1) + 10:00 rebuilt cleanly (2) = 3 total!
	var prev api.RepricePreviewResponse
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice/preview", api.RepriceRequestDTO{}, &prev)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/pricing/reprice", api.RepriceRequestDTO{
		PreviewDigest: prev.PreviewDigest,
		MaxEventID:    &prev.MaxEventID,
	}, nil)

	var sum nullableSummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, h09, h11), nil, &sum)
	if sum.Overview.TotalRequests != 3 {
		t.Fatalf("P0.2 REGRESSION: expected all 3 historical requests preserved (1 in 09:00 + 2 in 10:00), got %d", sum.Overview.TotalRequests)
	}
}

// P0.3 Acceptance Scenario:
// When USD ($200) and EUR (€180) subscriptions coexist, consolidated monetary totals in overview
// and reconciliation MUST be null (never summed to $380!), while currency_totals holds exact separated values.
func TestH1_2_MixedCurrenciesReturnNullConsolidatedTotals(t *testing.T) {
	_, _, ts, _ := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-mix-usd", api.SubscriptionDTO{
		ID: "sub-mix-usd", Name: "Claude USD", ProviderID: "claude", PlanName: "Max", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1,
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-mix-eur", api.SubscriptionDTO{
		ID: "sub-mix-eur", Name: "Codex EUR", ProviderID: "codex", PlanName: "Pro", Currency: "EUR", MonthlyFeeMicros: 180_000_000, ActivatedAtMs: jan1,
	}, nil)

	var sum nullableSummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &sum)
	if !sum.Overview.MixedCurrencies || sum.Overview.Currency != "MIXED" {
		t.Fatalf("expected mixed_currencies=true currency=MIXED, got %+v", sum.Overview)
	}
	if sum.Overview.ActualSpendMicros != nil || sum.Overview.ConfirmedSpendMicros != nil || sum.Overview.NetSavingsMicros != nil || sum.Reconciliation.ActualSpendMicros != nil {
		t.Fatalf("P0.3 REGRESSION: consolidated monetary totals MUST be null when currencies are mixed! overview=%+v recon=%+v", sum.Overview, sum.Reconciliation)
	}
	if sum.CurrencyTotals["USD"]["actual_spend_micros"] != 200_000_000 || sum.CurrencyTotals["EUR"]["actual_spend_micros"] != 180_000_000 {
		t.Fatalf("expected exact separated USD/EUR currency_totals, got %+v", sum.CurrencyTotals)
	}
}

// P1.1, P1.2 & P1.3 Acceptance Scenarios:
// - Filtered subscription rows separate selected-scope vs whole-subscription metrics cleanly.
// - A confirmed $0.00 PAYG invoice is NOT overwritten by API-equivalent estimates.
// - Full closed past period reports allocation_status="finalised"; partial sub-period reports "provisional".
func TestH1_2_FilteredSubScopeConfirmedZeroPaygAndPartialPeriodStatus(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan5 := time.Date(2026, 1, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	jan8 := time.Date(2026, 1, 8, 0, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// 1. Recurring subscription shared by claude-code (60%) and opencode (40%)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-scope", api.SubscriptionDTO{
		ID: "sub-scope", Name: "Claude Scope", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000,
		ActivatedAtMs: jan1, AllocationMethod: "tokens",
	}, nil)

	// 2. PAYG subscription with confirmed $0.00 invoice (e.g. promotional credits!)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-payg-zero", api.SubscriptionDTO{
		ID: "sub-payg-zero", Name: "OpenRouter Credits", ProviderID: "openrouter", PlanName: "PAYG",
		BillingMode: "payg_metered", Currency: "USD", MonthlyFeeMicros: 0, ActivatedAtMs: jan1,
	}, nil)
	var bpPayg api.BillingPeriodDTO
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/subscriptions/sub-payg-zero/billing-periods", api.BillingPeriodDTO{
		PeriodStartMs: jan1, PeriodEndMs: feb1, Currency: "USD",
	}, &bpPayg)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/billing-periods/"+bpPayg.ID+"/confirm", map[string]any{
		"confirmed_total_micros": 0, "status": "reconciled",
	}, nil)

	kCC := engine.HMACKeyHash(cfg.HMACSalt, "sk-scope-cc")
	kOC := engine.HMACKeyHash(cfg.HMACSalt, "sk-scope-oc")
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-sc-cc", api.ClientIdentityDTO{
		ID: "ci-sc-cc", ClientKeyHash: kCC, KeyLabel: "CC", HarnessID: "claude-code", ProjectID: "credvia", Status: "active",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-sc-oc", api.ClientIdentityDTO{
		ID: "ci-sc-oc", ClientKeyHash: kOC, KeyLabel: "OC", HarnessID: "opencode", ProjectID: "credvia", Status: "active",
	}, nil)

	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-h1", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "sc-1", RequestedAtMs: jan5, ProviderID: "claude", SubscriptionID: "sub-scope", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: kCC, InputTokens: 600_000, TotalTokens: 600_000, LatencyMs: 300},
			{RequestID: "sc-2", RequestedAtMs: jan5, ProviderID: "claude", SubscriptionID: "sub-scope", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: kOC, InputTokens: 400_000, TotalTokens: 400_000, LatencyMs: 300},
			{RequestID: "pz-1", RequestedAtMs: jan5, ProviderID: "openrouter", SubscriptionID: "sub-payg-zero", ExecutedModel: "deepseek-r1", ClientKeyHash: kOC, InputTokens: 1_000_000, OutputTokens: 500_000, TotalTokens: 1_500_000, LatencyMs: 300},
		},
	}, nil)

	// Verify P1.1: filtered to opencode -> sub-scope shows opencode's exact slice (1 req, 400k tokens, $80 spend)
	// AND preserves whole-subscription context (2 reqs, 1M tokens, $200 spend)!
	var filtSum nullableSummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&harness_id=opencode", ts.URL, jan1, feb1), nil, &filtSum)
	for _, s := range filtSum.Subscriptions {
		if s.ID == "sub-scope" {
			if s.Requests != 1 || s.TotalTokens != 400_000 || s.ProratedFeeMicros != 80_000_000 {
				t.Fatalf("P1.1 REGRESSION: filtered sub-scope must reflect opencode scope (1 req, 400k, $80), got %+v", s)
			}
			if s.SubscriptionTotalRequests != 2 || s.SubscriptionTotalTokens != 1_000_000 || s.SubscriptionActualSpendMicros != 200_000_000 {
				t.Fatalf("P1.1 REGRESSION: whole-subscription context mismatch: %+v", s)
			}
			if s.AllocationStatus != "finalised" {
				t.Fatalf("P1.3 expected full closed Jan period to be finalised, got %q", s.AllocationStatus)
			}
		}
		if s.ID == "sub-payg-zero" {
			// P1.2: Confirmed $0.00 PAYG invoice MUST remain $0.00 (NOT overwritten by API-equiv estimate!)
			if s.ProratedFeeMicros != 0 || s.SubscriptionActualSpendMicros != 0 {
				t.Fatalf("P1.2 REGRESSION: confirmed $0 PAYG invoice was overwritten by estimate: %+v", s)
			}
			if s.APIEquivMicros == 0 {
				t.Fatalf("expected non-zero API-equiv value for deepseek-r1 consumption")
			}
		}
	}

	// Verify P1.3: partial sub-period (Jan 1..Jan 8) reports provisional!
	var partialSum nullableSummaryResponse
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, jan8), nil, &partialSum)
	if partialSum.Window.AllocationStatus != "provisional" {
		t.Fatalf("P1.3 REGRESSION: partial billing period Jan 1..Jan 8 must be provisional, got %q", partialSum.Window.AllocationStatus)
	}
}

// UX-02 Regression Scenarios:
// 1. P0: Harness and project monetary totals enforce currency isolation (null consolidated total + exact per-currency totals).
// 2. P0: Daily actual expenditure is accrued across true calendar days (never divided evenly across only active traffic days).
// 3. Matrix payload: subscriptions[].harness_allocations includes tokens, requests, models, and unallocated_micros on idle seats.
func TestUX02_CurrencyIsolationCalendarDailyAndMatrixPayload(t *testing.T) {
	_, _, ts, cfg := setupTestServer(t)

	jan1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	jan5 := time.Date(2026, 1, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	jan20 := time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	feb1 := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	// 1. USD subscription + EUR subscription + Idle USD subscription
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-ux02-usd", api.SubscriptionDTO{
		ID: "sub-ux02-usd", Name: "Claude Max USD", ProviderID: "claude", PlanName: "Max",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 200_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-ux02-eur", api.SubscriptionDTO{
		ID: "sub-ux02-eur", Name: "Codex EUR", ProviderID: "codex", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "EUR", MonthlyFeeMicros: 180_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens",
	}, nil)
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-ux02-idle", api.SubscriptionDTO{
		ID: "sub-ux02-idle", Name: "Idle Seat", ProviderID: "claude", PlanName: "Pro",
		BillingMode: "fixed_recurring", Currency: "USD", MonthlyFeeMicros: 20_000_000, ActivatedAtMs: jan1, AllocationMethod: "tokens",
	}, nil)

	kCC := engine.HMACKeyHash(cfg.HMACSalt, "sk-ux02-cc")
	doJSON(t, http.MethodPut, ts.URL+"/api/v1/client-identities/ci-ux02-cc", api.ClientIdentityDTO{
		ID: "ci-ux02-cc", ClientKeyHash: kCC, KeyLabel: "CC", HarnessID: "claude-code", ProjectID: "credvia", Status: "active",
	}, nil)

	// Ingest only 2 active days (Jan 5 and Jan 20)
	doJSON(t, http.MethodPost, ts.URL+"/api/v1/ingest/usage-batch", api.IngestBatchRequest{
		CollectorVersion: "1.0.0", ProxyInstanceID: "proxy-ux02", CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{RequestID: "ux02-1", RequestedAtMs: jan5, ProviderID: "claude", SubscriptionID: "sub-ux02-usd", ExecutedModel: "claude-sonnet-4-6", ClientKeyHash: kCC, InputTokens: 500_000, TotalTokens: 500_000, LatencyMs: 320},
			{RequestID: "ux02-2", RequestedAtMs: jan20, ProviderID: "codex", SubscriptionID: "sub-ux02-eur", ExecutedModel: "gpt-5.3-codex", ClientKeyHash: kCC, InputTokens: 300_000, TotalTokens: 300_000, LatencyMs: 280},
		},
	}, nil)

	type ux02Summary struct {
		DailySeries []struct {
			Date              string           `json:"date"`
			Requests          int64            `json:"requests"`
			ActualSpendMicros *int64           `json:"actual_spend_micros"`
			ActualByCur       map[string]int64 `json:"actual_spend_by_currency"`
		} `json:"daily_series"`
		Subscriptions []struct {
			ID                string `json:"id"`
			UnallocatedMicros int64  `json:"unallocated_micros"`
			HarnessAllocs     []struct {
				HarnessID       string `json:"harness_id"`
				AllocatedMicros int64  `json:"allocated_micros"`
				Tokens          int64  `json:"tokens"`
				Requests        int64  `json:"requests"`
				Models          []struct {
					ModelID  string `json:"model_id"`
					Requests int64  `json:"requests"`
					Tokens   int64  `json:"tokens"`
				} `json:"models"`
			} `json:"harness_allocations"`
		} `json:"subscriptions"`
		Harnesses []struct {
			HarnessID       string                      `json:"harness_id"`
			Currency        string                      `json:"currency"`
			MixedCurrencies bool                        `json:"mixed_currencies"`
			AllocatedMicros *int64                      `json:"allocated_micros"`
			CurrencyTotals  map[string]map[string]int64 `json:"currency_totals"`
		} `json:"harnesses"`
		Projects []struct {
			ProjectID       string                      `json:"project_id"`
			Currency        string                      `json:"currency"`
			MixedCurrencies bool                        `json:"mixed_currencies"`
			AllocatedMicros *int64                      `json:"allocated_micros"`
			CurrencyTotals  map[string]map[string]int64 `json:"currency_totals"`
		} `json:"projects"`
	}

	// A. Mixed-currency query: harness & project MUST have null consolidated allocated_micros and exact USD/EUR maps!
	var mix ux02Summary
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d", ts.URL, jan1, feb1), nil, &mix)

	if len(mix.Harnesses) != 1 || !mix.Harnesses[0].MixedCurrencies || mix.Harnesses[0].Currency != "MIXED" || mix.Harnesses[0].AllocatedMicros != nil {
		t.Fatalf("UX-02 P0 REGRESSION: mixed-currency harness must isolate currencies with null allocated_micros, got %+v", mix.Harnesses)
	}
	if mix.Harnesses[0].CurrencyTotals["USD"]["allocated_micros"] != 200_000_000 || mix.Harnesses[0].CurrencyTotals["EUR"]["allocated_micros"] != 180_000_000 {
		t.Fatalf("UX-02 P0 REGRESSION: unexpected harness currency_totals: %+v", mix.Harnesses[0].CurrencyTotals)
	}
	if len(mix.Projects) != 1 || !mix.Projects[0].MixedCurrencies || mix.Projects[0].Currency != "MIXED" || mix.Projects[0].AllocatedMicros != nil {
		t.Fatalf("UX-02 P0 REGRESSION: mixed-currency project must isolate currencies with null allocated_micros, got %+v", mix.Projects)
	}
	if mix.Projects[0].CurrencyTotals["USD"]["allocated_micros"] != 200_000_000 || mix.Projects[0].CurrencyTotals["EUR"]["allocated_micros"] != 180_000_000 {
		t.Fatalf("UX-02 P0 REGRESSION: unexpected project currency_totals: %+v", mix.Projects[0].CurrencyTotals)
	}

	// B. Verify matrix enrichment (tokens, requests, models, and unallocated_micros on idle seat)
	var foundUSD, foundIdle bool
	for _, s := range mix.Subscriptions {
		if s.ID == "sub-ux02-usd" {
			foundUSD = true
			if len(s.HarnessAllocs) != 1 || s.HarnessAllocs[0].Tokens != 500_000 || s.HarnessAllocs[0].Requests != 1 || len(s.HarnessAllocs[0].Models) != 1 || s.HarnessAllocs[0].Models[0].ModelID != "claude-sonnet-4-6" {
				t.Fatalf("UX-02 matrix payload missing tokens/requests/models on sub-ux02-usd: %+v", s.HarnessAllocs)
			}
		}
		if s.ID == "sub-ux02-idle" {
			foundIdle = true
			if s.UnallocatedMicros != 20_000_000 {
				t.Fatalf("UX-02 expected unallocated_micros=20000000 on idle seat, got %d", s.UnallocatedMicros)
			}
		}
	}
	if !foundUSD || !foundIdle {
		t.Fatalf("expected both sub-ux02-usd and sub-ux02-idle in summary")
	}

	// C. Single-currency query (provider=claude -> USD only): verify calendar-accurate daily actual spend across all 31 days of January!
	var usdOnly ux02Summary
	doJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/summary?start_ms=%d&end_ms=%d&provider_id=claude", ts.URL, jan1, feb1), nil, &usdOnly)
	if len(usdOnly.DailySeries) != 31 {
		t.Fatalf("UX-02 P0 REGRESSION: expected 31 calendar days in January daily_series (not just active traffic days), got %d", len(usdOnly.DailySeries))
	}
	var sumDailyActual int64
	for _, d := range usdOnly.DailySeries {
		if d.ActualSpendMicros == nil {
			t.Fatalf("expected non-null actual_spend_micros on single-currency day %s", d.Date)
		}
		// $220 / 31 days ~= $7.10/day — must NEVER be $220 on a single active day!
		if *d.ActualSpendMicros > 8_000_000 {
			t.Fatalf("UX-02 P0 REGRESSION: day %s actual spend %d looks concentrated on active day instead of calendar-accrued", d.Date, *d.ActualSpendMicros)
		}
		sumDailyActual += *d.ActualSpendMicros
	}
	if sumDailyActual != 220_000_000 {
		t.Fatalf("UX-02 P0 REGRESSION: sum of daily calendar actual spend (%d) must equal exact period spend (220000000)", sumDailyActual)
	}
}
