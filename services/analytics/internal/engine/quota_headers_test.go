package engine

import (
	"math"
	"testing"
)

func TestParseQuotaHeaders_AnthropicUnifiedFixture(t *testing.T) {
	headers := map[string]string{
		"anthropic-ratelimit-unified-5h-utilization": "1.0",
		"anthropic-ratelimit-unified-5h-status":      "rejected",
		"anthropic-ratelimit-unified-5h-reset":       "1798401600",
		"anthropic-ratelimit-unified-7d-utilization": "0.53",
		"anthropic-ratelimit-unified-7d-status":      "allowed",
		"anthropic-ratelimit-unified-7d-reset":       "1798822800",
	}

	// Pass HTTP 429 to confirm a response-wide 429 NEVER marks the 7d window rejected.
	got := ParseQuotaHeaders(headers, 429)
	if len(got) != 2 {
		t.Fatalf("expected 2 parsed unified windows, got %d: %+v", len(got), got)
	}

	w5h := got[0]
	if w5h.WindowKind != "rolling_5h" || w5h.UnitLabel != "percent" || w5h.Provenance != "provider_reported" || w5h.ModelScope != "*" {
		t.Fatalf("unexpected 5h metadata: %+v", w5h)
	}
	if w5h.UtilizationPct == nil || math.Abs(*w5h.UtilizationPct-100.0) > 1e-6 {
		t.Fatalf("expected 5h utilization_pct=100, got %v", w5h.UtilizationPct)
	}
	if w5h.RemainingPct == nil || math.Abs(*w5h.RemainingPct-0.0) > 1e-6 {
		t.Fatalf("expected 5h remaining_pct=0, got %v", w5h.RemainingPct)
	}
	if w5h.ResetsAtMs == nil || *w5h.ResetsAtMs != 1798401600000 {
		t.Fatalf("expected 5h resets_at_ms=1798401600000, got %v", w5h.ResetsAtMs)
	}
	if !w5h.RateLimited || w5h.WindowStatus != "rejected" {
		t.Fatalf("expected 5h rate_limited=true status=rejected, got rl=%v status=%q", w5h.RateLimited, w5h.WindowStatus)
	}
	if w5h.RemainingUnits != nil || w5h.LimitUnits != nil {
		t.Fatalf("expected absolute units nil for unified percent window, got rem=%v lim=%v", w5h.RemainingUnits, w5h.LimitUnits)
	}

	w7d := got[1]
	if w7d.WindowKind != "rolling_7d" || w7d.UnitLabel != "percent" || w7d.Provenance != "provider_reported" || w7d.ModelScope != "*" {
		t.Fatalf("unexpected 7d metadata: %+v", w7d)
	}
	if w7d.UtilizationPct == nil || math.Abs(*w7d.UtilizationPct-53.0) > 1e-6 {
		t.Fatalf("expected 7d utilization_pct=53, got %v", w7d.UtilizationPct)
	}
	if w7d.RemainingPct == nil || math.Abs(*w7d.RemainingPct-47.0) > 1e-6 {
		t.Fatalf("expected 7d remaining_pct=47, got %v", w7d.RemainingPct)
	}
	if w7d.ResetsAtMs == nil || *w7d.ResetsAtMs != 1798822800000 {
		t.Fatalf("expected 7d resets_at_ms=1798822800000, got %v", w7d.ResetsAtMs)
	}
	if w7d.RateLimited || w7d.WindowStatus != "allowed" {
		t.Fatalf("expected 7d rate_limited=false even on HTTP 429, got rl=%v status=%q", w7d.RateLimited, w7d.WindowStatus)
	}
}

func TestParseQuotaHeaders_IndependentAndMalformedAndSeparateGeneric(t *testing.T) {
	headers := map[string]string{
		// Only 7d present with valid fraction; 5h has out-of-range fraction (> 1) and status
		"anthropic-ratelimit-unified-5h-utilization": "1.25",
		"anthropic-ratelimit-unified-5h-status":      "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.2",
		"anthropic-ratelimit-unified-7d-reset":       "1798822800",
		"anthropic-ratelimit-unified-7d_sonnet-utilization": "0.75",
		"anthropic-ratelimit-unified-7d_sonnet-status":      "allowed",
		// Completely malformed with no status or reset -> ignored
		"anthropic-ratelimit-unified-monthly-utilization": "NaN",
		// Generic request/token headers kept strictly separate
		"anthropic-ratelimit-tokens-limit":     "100000",
		"anthropic-ratelimit-tokens-remaining": "25000",
		"anthropic-ratelimit-tokens-reset":     "2026-12-27T18:00:00Z",
	}

	got := ParseQuotaHeaders(headers, 200)
	byKey := map[string]ParsedHeaderQuota{}
	for _, g := range got {
		byKey[g.WindowKind+"|"+g.ModelScope+"|"+g.UnitLabel] = g
	}

	// 5h malformed utilization stays nil (unknown)
	w5h, ok := byKey["rolling_5h|*|percent"]
	if !ok {
		t.Fatalf("expected 5h status-only entry, got %+v", got)
	}
	if w5h.UtilizationPct != nil || w5h.RemainingPct != nil {
		t.Fatalf("expected malformed utilization to remain unknown (nil), got util=%v rem=%v", w5h.UtilizationPct, w5h.RemainingPct)
	}

	// 7d valid
	w7d, ok := byKey["rolling_7d|*|percent"]
	if !ok || w7d.UtilizationPct == nil || *w7d.UtilizationPct != 20.0 || *w7d.RemainingPct != 80.0 {
		t.Fatalf("unexpected 7d entry: %+v", w7d)
	}

	// 7d sonnet scoped
	wSonnet, ok := byKey["rolling_7d|sonnet|percent"]
	if !ok || wSonnet.UtilizationPct == nil || *wSonnet.UtilizationPct != 75.0 || *wSonnet.RemainingPct != 25.0 {
		t.Fatalf("unexpected 7d sonnet entry: %+v", wSonnet)
	}

	// Monthly NaN-only ignored
	if _, exists := byKey["rolling_monthly|*|percent"]; exists {
		t.Fatalf("expected NaN-only monthly window to be omitted")
	}

	// Generic tokens limit kept separate
	wTok, ok := byKey["rolling_tokens|*|tokens"]
	if !ok || wTok.RemainingUnits == nil || *wTok.RemainingUnits != 25000 || wTok.LimitUnits == nil || *wTok.LimitUnits != 100000 {
		t.Fatalf("unexpected generic tokens entry: %+v", wTok)
	}
}
