package engine

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"math/big"
	"sort"
	"strings"
)

type TokenSemantics string

const (
	SemanticsIndependent       TokenSemantics = "independent"
	SemanticsSeparateReasoning TokenSemantics = "separate_reasoning"
	SemanticsSubset            TokenSemantics = "subset"
	SemanticsUnknown           TokenSemantics = "unknown"
)

type TokenQuality string

const (
	TokenQualityComplete     TokenQuality = "complete"
	TokenQualityUnclassified TokenQuality = "unclassified"
	TokenQualityInconsistent TokenQuality = "inconsistent"
	TokenQualityMissing      TokenQuality = "missing"
)

type PricingStatus string

const (
	PricingStatusPriced             PricingStatus = "priced"
	PricingStatusUnpricedModel      PricingStatus = "unpriced_model"
	PricingStatusMissingTokens      PricingStatus = "missing_tokens"
	PricingStatusFailedZero         PricingStatus = "failed_zero"
	PricingStatusPartialUnsupported PricingStatus = "partial_unsupported"
)

type RawTokenCounters struct {
	InputTokens           int64
	OutputTokens          int64
	ReasoningTokens       int64
	CachedTokens          int64
	CacheReadTokens       int64
	CacheCreationTokens   int64
	CacheCreation5mTokens *int64
	CacheCreation1hTokens *int64
	TotalTokens           int64
}

type CanonicalTokenBreakdown struct {
	Quality               TokenQuality
	InputUncachedTokens   int64
	CacheReadTokens       int64
	CacheWrite5mTokens    int64
	CacheWrite1hTokens    int64
	OutputNonReasonTokens int64
	ReasoningTokens       int64
	UnclassifiedTokens    int64
	TotalTokens           int64
}

type PricingSchedule struct {
	ID                     string
	ProviderID             string
	ModelID                string
	SourceProviderID       string
	SourceModelID          string
	MatchReason            string
	Unit                   string
	ServiceTier            string
	ContextTierMinTokens   int64
	Currency               string
	InputMicrosPer1M       int64
	OutputMicrosPer1M      int64
	CacheReadMicrosPer1M   int64
	CacheWrite5mMicrosPer1M int64
	CacheWrite1hMicrosPer1M int64
	ReasoningMicrosPer1M   *int64
	EffectiveFrom          int64
	EffectiveTo            *int64
	PricingSource          string
	Version                int
	ContentDigest          string
	ObservedAt             *int64
	ValidatedAt            *int64
	IsLegacyBaseline       bool
	CacheReadSupported     bool
	CacheWrite5mSupported  bool
	CacheWrite1hSupported  bool
	ReasoningRateMode      string // "explicit" | "inherit_output" | "included_in_output"
	UnsupportedDimensions  []string
	Status                 string // "active" | "superseded" | "retired" | "quarantined" | "unsupported"
	Notes                  string
}

type PricingResult struct {
	Status            PricingStatus
	Micros            *int64
	ScheduleID        *string
	ScheduleVersion   *int
	PricingSource     string
	MatchReason       string
	ValidatedAt       *int64
	Currency          string
	UnsupportedReason string
}

type AllocationInput struct {
	Key    string
	Weight int64
}

type AllocationOutput struct {
	Key              string
	AllocatedMicros  int64
	ShareBasisPoints int
}

func ProviderSemantics(providerID string) TokenSemantics {
	p := strings.ToLower(strings.TrimSpace(providerID))
	switch {
	case p == "claude" || p == "anthropic":
		return SemanticsIndependent
	case p == "gemini" || p == "gemini-cli" || p == "vertex" || p == "aistudio" || p == "antigravity":
		return SemanticsSeparateReasoning
	case p == "openai" || p == "codex" || p == "openai-compatibility" || strings.HasPrefix(p, "openai-compatible") || p == "openrouter" || p == "xai" || p == "kimi" || p == "qwen" || p == "deepseek":
		return SemanticsSubset
	default:
		return SemanticsUnknown
	}
}

func clampZero(n int64) int64 {
	if n < 0 {
		return 0
	}
	return n
}

func NormalizeTokens(providerID string, raw RawTokenCounters) CanonicalTokenBreakdown {
	sem := ProviderSemantics(providerID)
	input := clampZero(raw.InputTokens)
	output := clampZero(raw.OutputTokens)
	reasoning := clampZero(raw.ReasoningTokens)
	cacheRead := clampZero(raw.CacheReadTokens)
	if cacheRead == 0 && raw.CachedTokens > 0 {
		cacheRead = clampZero(raw.CachedTokens)
	}
	cacheCreate := clampZero(raw.CacheCreationTokens)
	var cw5, cw1 int64
	if raw.CacheCreation5mTokens != nil || raw.CacheCreation1hTokens != nil {
		if raw.CacheCreation5mTokens != nil {
			cw5 = clampZero(*raw.CacheCreation5mTokens)
		}
		if raw.CacheCreation1hTokens != nil {
			cw1 = clampZero(*raw.CacheCreation1hTokens)
		}
		if cw5+cw1 == 0 && cacheCreate > 0 {
			cw5 = cacheCreate
		}
	} else {
		cw5 = cacheCreate
	}

	var inUncached, outNonReason int64
	inconsistentDiff := false
	switch sem {
	case SemanticsIndependent:
		inUncached = input
		outNonReason = output
	case SemanticsSeparateReasoning:
		diffIn := input - cacheRead - (cw5 + cw1)
		if diffIn < 0 {
			inconsistentDiff = true
			diffIn = 0
		}
		inUncached = diffIn
		outNonReason = output
	default:
		// OpenAI / Codex / Subset default: cached is subset of input; reasoning is subset of output
		diffIn := input - cacheRead - (cw5 + cw1)
		diffOut := output - reasoning
		if diffIn < 0 || diffOut < 0 {
			inconsistentDiff = true
		}
		inUncached = clampZero(diffIn)
		outNonReason = clampZero(diffOut)
	}

	sumKnown := inUncached + cacheRead + cw5 + cw1 + outNonReason + reasoning
	reportedTotal := clampZero(raw.TotalTokens)

	if reportedTotal == 0 && sumKnown == 0 {
		return CanonicalTokenBreakdown{Quality: TokenQualityMissing}
	}

	total := reportedTotal
	if total < sumKnown {
		total = sumKnown
	}
	unclassified := clampZero(total - sumKnown)

	quality := TokenQualityComplete
	if inconsistentDiff || (reportedTotal > 0 && sumKnown > reportedTotal) {
		quality = TokenQualityInconsistent
	} else if unclassified > 0 {
		quality = TokenQualityUnclassified
	}

	return CanonicalTokenBreakdown{
		Quality:               quality,
		InputUncachedTokens:   inUncached,
		CacheReadTokens:       cacheRead,
		CacheWrite5mTokens:    cw5,
		CacheWrite1hTokens:    cw1,
		OutputNonReasonTokens: outNonReason,
		ReasoningTokens:       reasoning,
		UnclassifiedTokens:    unclassified,
		TotalTokens:           total,
	}
}

var (
	bigMillion     = big.NewInt(1_000_000)
	bigHalfMillion = big.NewInt(500_000)
)

func mulDivMillionHalfUp(tokens, rateMicrosPer1M int64) int64 {
	if tokens <= 0 || rateMicrosPer1M <= 0 {
		return 0
	}
	num := new(big.Int).Mul(big.NewInt(tokens), big.NewInt(rateMicrosPer1M))
	num.Add(num, bigHalfMillion)
	num.Quo(num, bigMillion)
	return num.Int64()
}

// PriceEvent computes exact micro-USD API-equivalent cost.
// Unknown / unpriced models ALWAYS return Micros == nil (never coerced to 0).
// If a request incurs a billing dimension (such as 1h cache writes) not supported by the
// matched schedule, valuation is marked partial_unsupported with Micros == nil.
// Missing optional rates for unused dimensions do NOT invalidate otherwise complete usage.
func PriceEvent(b CanonicalTokenBreakdown, schedule *PricingSchedule, failed bool) PricingResult {
	if failed && b.TotalTokens == 0 {
		z := int64(0)
		return PricingResult{Status: PricingStatusFailedZero, Micros: &z, Currency: "USD"}
	}
	if b.Quality == TokenQualityMissing || b.Quality == TokenQualityInconsistent || b.TotalTokens == 0 {
		return PricingResult{Status: PricingStatusMissingTokens, Micros: nil, Currency: "USD"}
	}
	if schedule == nil || schedule.Status == "unsupported" || schedule.Status == "quarantined" {
		return PricingResult{Status: PricingStatusUnpricedModel, Micros: nil, Currency: "USD"}
	}

	cur := schedule.Currency
	if cur == "" {
		cur = "USD"
	}
	sid := schedule.ID
	ver := schedule.Version
	if ver <= 0 {
		ver = 1
	}

	// F05: Never silently price cached input as free ($0) when the schedule lacks a verified cache_read tariff!
	// Explicit free cache_read ("0") sets CacheReadSupported=true; absent/unavailable sets CacheReadSupported=false.
	if b.CacheReadTokens > 0 && !schedule.CacheReadSupported && schedule.CacheReadMicrosPer1M == 0 {
		return PricingResult{
			Status:            PricingStatusPartialUnsupported,
			Micros:            nil,
			ScheduleID:        &sid,
			ScheduleVersion:   &ver,
			PricingSource:     schedule.PricingSource,
			MatchReason:       schedule.MatchReason,
			ValidatedAt:       schedule.ValidatedAt,
			Currency:          cur,
			UnsupportedReason: "missing_cache_read_rate",
		}
	}

	// Never silently price 1h cache writes with 0 or 5m rate when the schedule lacks a verified 1h tariff!
	if b.CacheWrite1hTokens > 0 && !schedule.CacheWrite1hSupported && schedule.CacheWrite1hMicrosPer1M == 0 {
		return PricingResult{
			Status:            PricingStatusPartialUnsupported,
			Micros:            nil,
			ScheduleID:        &sid,
			ScheduleVersion:   &ver,
			PricingSource:     schedule.PricingSource,
			MatchReason:       schedule.MatchReason,
			ValidatedAt:       schedule.ValidatedAt,
			Currency:          cur,
			UnsupportedReason: "missing_cache_write_1h_rate",
		}
	}
	if b.CacheWrite5mTokens > 0 && !schedule.CacheWrite5mSupported && schedule.CacheWrite5mMicrosPer1M == 0 {
		return PricingResult{
			Status:            PricingStatusPartialUnsupported,
			Micros:            nil,
			ScheduleID:        &sid,
			ScheduleVersion:   &ver,
			PricingSource:     schedule.PricingSource,
			MatchReason:       schedule.MatchReason,
			ValidatedAt:       schedule.ValidatedAt,
			Currency:          cur,
			UnsupportedReason: "missing_cache_write_5m_rate",
		}
	}

	// Reasoning accounting:
	// - When ReasoningRateMode == "included_in_output" and output already included reasoning (non-zero output),
	//   do NOT double-charge reasoning tokens.
	// - Otherwise price ReasoningTokens at ReasoningMicrosPer1M if explicitly specified, or OutputMicrosPer1M.
	var reasonCost int64
	if b.ReasoningTokens > 0 && schedule.ReasoningRateMode != "included_in_output" {
		reasonRate := schedule.OutputMicrosPer1M
		if schedule.ReasoningMicrosPer1M != nil {
			reasonRate = *schedule.ReasoningMicrosPer1M
		}
		reasonCost = mulDivMillionHalfUp(b.ReasoningTokens, reasonRate)
	}

	total := int64(0)
	total += mulDivMillionHalfUp(b.InputUncachedTokens, schedule.InputMicrosPer1M)
	total += mulDivMillionHalfUp(b.CacheReadTokens, schedule.CacheReadMicrosPer1M)
	total += mulDivMillionHalfUp(b.CacheWrite5mTokens, schedule.CacheWrite5mMicrosPer1M)
	total += mulDivMillionHalfUp(b.CacheWrite1hTokens, schedule.CacheWrite1hMicrosPer1M)
	total += mulDivMillionHalfUp(b.OutputNonReasonTokens, schedule.OutputMicrosPer1M)
	total += reasonCost

	return PricingResult{
		Status:          PricingStatusPriced,
		Micros:          &total,
		ScheduleID:      &sid,
		ScheduleVersion: &ver,
		PricingSource:   schedule.PricingSource,
		MatchReason:     schedule.MatchReason,
		ValidatedAt:     schedule.ValidatedAt,
		Currency:        cur,
	}
}

// AllocateHamilton distributes totalMicros across weighted items with EXACT 0-micro residual
// using the Largest Remainder (Hamilton) method with deterministic tie-breaking on Key.
func AllocateHamilton(totalMicros int64, items []AllocationInput) []AllocationOutput {
	if len(items) == 0 {
		return nil
	}
	bigSumW := new(big.Int)
	for _, it := range items {
		if it.Weight > 0 {
			bigSumW.Add(bigSumW, big.NewInt(it.Weight))
		}
	}
	if bigSumW.Sign() <= 0 {
		out := make([]AllocationOutput, len(items))
		for i, it := range items {
			out[i] = AllocationOutput{Key: it.Key, AllocatedMicros: 0, ShareBasisPoints: 0}
		}
		return out
	}

	type row struct {
		idx   int
		key   string
		floor int64
		rem   *big.Int
		bp    int
		bpRem *big.Int
	}

	bigTotal := big.NewInt(totalMicros)
	big10k := big.NewInt(10_000)

	rows := make([]row, len(items))
	var floorSum int64
	bpSum := 0
	for i, it := range items {
		w := clampZero(it.Weight)
		num := new(big.Int).Mul(bigTotal, big.NewInt(w))
		q, r := new(big.Int).QuoRem(num, bigSumW, new(big.Int))
		r.Abs(r)

		bpNum := new(big.Int).Mul(big10k, big.NewInt(w))
		bpQ, bpR := new(big.Int).QuoRem(bpNum, bigSumW, new(big.Int))
		bpR.Abs(bpR)

		rows[i] = row{
			idx:   i,
			key:   it.Key,
			floor: q.Int64(),
			rem:   r,
			bp:    int(bpQ.Int64()),
			bpRem: bpR,
		}
		floorSum += q.Int64()
		bpSum += int(bpQ.Int64())
	}

	// Distribute leftover micros by largest remainder
	remMicros := totalMicros - floorSum
	order := make([]int, len(rows))
	for i := range rows {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool {
		ra, rb := rows[order[a]], rows[order[b]]
		cmp := ra.rem.Cmp(rb.rem)
		if cmp != 0 {
			return cmp > 0
		}
		return ra.key < rb.key
	})
	step := int64(1)
	if remMicros < 0 {
		step = -1
		remMicros = -remMicros
	}
	for i := int64(0); i < remMicros && int(i) < len(order); i++ {
		rows[order[i]].floor += step
	}

	// Distribute leftover basis points so sum == 10000
	remBP := 10_000 - bpSum
	bpOrder := make([]int, len(rows))
	for i := range rows {
		bpOrder[i] = i
	}
	sort.Slice(bpOrder, func(a, b int) bool {
		ra, rb := rows[bpOrder[a]], rows[bpOrder[b]]
		cmp := ra.bpRem.Cmp(rb.bpRem)
		if cmp != 0 {
			return cmp > 0
		}
		return ra.key < rb.key
	})
	for i := 0; i < remBP && i < len(bpOrder); i++ {
		rows[bpOrder[i]].bp++
	}

	out := make([]AllocationOutput, len(rows))
	for _, r := range rows {
		out[r.idx] = AllocationOutput{
			Key:              r.key,
			AllocatedMicros:  r.floor,
			ShareBasisPoints: r.bp,
		}
	}
	return out
}

func HMACKeyHash(salt, rawKey string) string {
	trimmed := strings.TrimSpace(rawKey)
	if trimmed == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(salt))
	mac.Write([]byte(trimmed))
	return hex.EncodeToString(mac.Sum(nil))
}

var allowedSafeHeaders = map[string]bool{
	"retry-after":                        true,
	"x-request-id":                       true,
	"request-id":                         true,
	"openai-processing-ms":               true,
	"x-ratelimit-limit-requests":         true,
	"x-ratelimit-remaining-requests":     true,
	"x-ratelimit-reset-requests":         true,
	"x-ratelimit-limit-tokens":           true,
	"x-ratelimit-remaining-tokens":       true,
	"x-ratelimit-reset-tokens":           true,
	"anthropic-ratelimit-requests-limit": true,
	"anthropic-ratelimit-requests-remaining": true,
	"anthropic-ratelimit-requests-reset": true,
	"anthropic-ratelimit-tokens-limit":   true,
	"anthropic-ratelimit-tokens-remaining": true,
	"anthropic-ratelimit-tokens-reset":   true,
}

func SanitizeSafeHeaders(in map[string]string) map[string]string {
	if len(in) == 0 {
		return map[string]string{}
	}
	out := make(map[string]string)
	for k, v := range in {
		lk := strings.ToLower(strings.TrimSpace(k))
		if allowedSafeHeaders[lk] || strings.HasPrefix(lk, "x-ratelimit-") || strings.HasPrefix(lk, "anthropic-ratelimit-") {
			val := strings.TrimSpace(v)
			if len(val) > 128 {
				val = val[:128]
			}
			out[lk] = val
		}
	}
	return out
}
