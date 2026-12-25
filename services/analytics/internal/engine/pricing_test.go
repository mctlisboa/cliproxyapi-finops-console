package engine

import "testing"

func TestNormalizeTokensAcrossProviders(t *testing.T) {
	// Claude (independent): uncached input + cache read + cache write + output + reasoning = total
	cw5 := int64(200)
	claude := NormalizeTokens("claude", RawTokenCounters{
		InputTokens:           1000,
		CacheReadTokens:       5000,
		CacheCreationTokens:   200,
		CacheCreation5mTokens: &cw5,
		OutputTokens:          400,
		ReasoningTokens:       300,
		TotalTokens:           6900,
	})
	if claude.InputUncachedTokens != 1000 || claude.OutputNonReasonTokens != 400 || claude.TotalTokens != 6900 || claude.Quality != TokenQualityComplete {
		t.Fatalf("unexpected claude breakdown: %+v", claude)
	}

	// OpenAI/Codex (subset): cached is subset of input, reasoning is subset of output
	codex := NormalizeTokens("codex", RawTokenCounters{
		InputTokens:     5000,
		CachedTokens:    3500,
		OutputTokens:    1200,
		ReasoningTokens: 800,
		TotalTokens:     6200,
	})
	if codex.InputUncachedTokens != 1500 || codex.CacheReadTokens != 3500 || codex.OutputNonReasonTokens != 400 || codex.ReasoningTokens != 800 {
		t.Fatalf("unexpected codex breakdown: %+v", codex)
	}

	// Gemini (separate_reasoning): cache subset of input, reasoning separate from output
	gemini := NormalizeTokens("gemini", RawTokenCounters{
		InputTokens:     4000,
		CachedTokens:    1000,
		OutputTokens:    500,
		ReasoningTokens: 700,
		TotalTokens:     5200,
	})
	if gemini.InputUncachedTokens != 3000 || gemini.OutputNonReasonTokens != 500 || gemini.ReasoningTokens != 700 {
		t.Fatalf("unexpected gemini breakdown: %+v", gemini)
	}
}

func TestPriceEventNeverCoercesUnknownToZero(t *testing.T) {
	b := NormalizeTokens("kimi", RawTokenCounters{
		InputTokens:  10000,
		OutputTokens: 2000,
		TotalTokens:  12000,
	})
	res := PriceEvent(b, nil, false)
	if res.Status != PricingStatusUnpricedModel || res.Micros != nil {
		t.Fatalf("expected unpriced_model with nil micros, got %+v", res)
	}

	sched := &PricingSchedule{
		ID:                      "prc-opus",
		ProviderID:              "claude",
		ModelID:                 "claude-opus-4-6",
		Currency:                "USD",
		InputMicrosPer1M:        15_000_000,
		OutputMicrosPer1M:       75_000_000,
		CacheReadMicrosPer1M:    1_500_000,
		CacheWrite5mMicrosPer1M: 18_750_000,
	}
	bc := NormalizeTokens("claude", RawTokenCounters{
		InputTokens:         1_000_000,
		OutputTokens:        1_000_000,
		CacheReadTokens:     1_000_000,
		CacheCreationTokens: 1_000_000,
		TotalTokens:         4_000_000,
	})
	priced := PriceEvent(bc, sched, false)
	// $15 + $75 + $1.50 + $18.75 = $110.25 = 110,250,000 micros
	if priced.Status != PricingStatusPriced || priced.Micros == nil || *priced.Micros != 110_250_000 {
		t.Fatalf("expected 110250000 micros, got %+v", priced)
	}
}

func TestAllocateHamiltonExactZeroResidual(t *testing.T) {
	total := int64(200_000_000) // $200.00 across 3 equal seats (not divisible by 3!)
	out := AllocateHamilton(total, []AllocationInput{
		{Key: "claude-code", Weight: 1},
		{Key: "codex-cli", Weight: 1},
		{Key: "cursor", Weight: 1},
	})
	var sum int64
	bpSum := 0
	for _, r := range out {
		sum += r.AllocatedMicros
		bpSum += r.ShareBasisPoints
	}
	if sum != total {
		t.Fatalf("allocation residual non-zero: got %d want %d", sum, total)
	}
	if bpSum != 10_000 {
		t.Fatalf("basis points sum != 10000: got %d", bpSum)
	}
}

func TestSanitizeSafeHeadersDropsSecrets(t *testing.T) {
	clean := SanitizeSafeHeaders(map[string]string{
		"Authorization":              "Bearer sk-secret-do-not-store",
		"X-Api-Key":                  "sk-ant-secret",
		"Set-Cookie":                 "session=secret",
		"Retry-After":                "12",
		"Anthropic-Ratelimit-Tokens-Remaining": "42000",
	})
	if len(clean) != 2 {
		t.Fatalf("expected only 2 allowlisted headers, got %+v", clean)
	}
	if _, bad := clean["authorization"]; bad {
		t.Fatalf("authorization header leaked!")
	}
}
