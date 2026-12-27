package pricing

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// StagedQuote represents one normalized, validated quote candidate parsed from an external feed
// prior to atomic versioned publication into pricing_schedules.
type StagedQuote struct {
	LocalProviderID        string
	LocalModelID           string
	SourceProviderID       string
	SourceModelID          string
	PricingSource          string // "models_dev" | "openrouter_estimate" | "openrouter_catalog"
	MatchReason            string
	ServiceTier            string
	ContextTierMinTokens   int64
	Currency               string
	Unit                   string
	InputMicrosPer1M       int64
	OutputMicrosPer1M      int64
	CacheReadMicrosPer1M   int64
	CacheWrite5mMicrosPer1M int64
	CacheWrite1hMicrosPer1M int64
	ReasoningMicrosPer1M   *int64
	CacheReadSupported     bool
	CacheWrite5mSupported  bool
	CacheWrite1hSupported  bool
	ReasoningRateMode      string // "explicit" | "inherit_output" | "included_in_output"
	UnsupportedDimensions  []string
	Status                 string // "active" | "unsupported"
	Notes                  string
	ContentDigest          string
}

type ParseFeedResult struct {
	FeedID           string
	RawModelCount    int
	Quotes           []StagedQuote
	QuarantinedCount int
	Warnings         []string
}

func computeQuoteDigest(q StagedQuote) string {
	reas := "nil"
	if q.ReasoningMicrosPer1M != nil {
		reas = strconv.FormatInt(*q.ReasoningMicrosPer1M, 10)
	}
	unsup := strings.Join(q.UnsupportedDimensions, ",")
	payload := fmt.Sprintf("%s|%s|%s|%s|%s|%d|%s|%d|%d|%d|%d|%d|%s|%t|%t|%t|%s|%s|%s",
		q.LocalProviderID, q.LocalModelID, q.PricingSource, q.SourceProviderID, q.SourceModelID,
		q.ContextTierMinTokens, q.Currency, q.InputMicrosPer1M, q.OutputMicrosPer1M,
		q.CacheReadMicrosPer1M, q.CacheWrite5mMicrosPer1M, q.CacheWrite1hMicrosPer1M,
		reas, q.CacheReadSupported, q.CacheWrite5mSupported, q.CacheWrite1hSupported, q.ReasoningRateMode, q.Status, unsup)
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:16])
}

func rawTokenToString(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return ""
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var unq string
		if err := json.Unmarshal(raw, &unq); err == nil {
			return strings.TrimSpace(unq)
		}
	}
	return s
}

// ParseModelsDev parses https://models.dev/api.json?type=all using exact decimal arithmetic.
// models.dev expresses token rates in USD per 1,000,000 tokens (multiply by 10^6 -> micro-USD/1M).
func ParseModelsDev(body []byte, discoveredLocalPairs map[string]string) (*ParseFeedResult, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, fmt.Errorf("models.dev response body is empty")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()

	var root map[string]json.RawMessage
	if err := dec.Decode(&root); err != nil {
		return nil, fmt.Errorf("decode models.dev root object: %w", err)
	}
	if len(root) == 0 {
		return nil, fmt.Errorf("models.dev root object contains zero providers")
	}

	res := &ParseFeedResult{FeedID: "models_dev"}

	type mdProvider struct {
		ID     string                     `json:"id"`
		Models map[string]json.RawMessage `json:"models"`
	}
	type mdModel struct {
		ID   string                     `json:"id"`
		Name string                     `json:"name"`
		Cost map[string]json.RawMessage `json:"cost"`
	}
	type mdTierObj struct {
		Type string          `json:"type"`
		Size json.RawMessage `json:"size"`
	}

	// Sort providers for deterministic output
	provKeys := make([]string, 0, len(root))
	for k := range root {
		provKeys = append(provKeys, k)
	}
	sort.Strings(provKeys)

	for _, provKey := range provKeys {
		var p mdProvider
		if err := json.Unmarshal(root[provKey], &p); err != nil {
			res.QuarantinedCount++
			continue
		}
		if len(p.Models) == 0 {
			continue
		}
		targets := modelsDevProviderTargets[strings.ToLower(provKey)]
		// Also include any discovered local provider whose explicit alias maps to provKey
		targetMap := map[string]string{}
		for _, t := range targets {
			targetMap[t.LocalProvider] = t.MatchReason
		}
		for localProv := range discoveredLocalPairs {
			if mapped, ok := ModelsDevProviderForLocal(localProv); ok && mapped == strings.ToLower(provKey) {
				if _, exists := targetMap[localProv]; !exists {
					if localProv == strings.ToLower(provKey) {
						targetMap[localProv] = "exact_primary"
					} else {
						targetMap[localProv] = "alias_primary"
					}
				}
			}
		}
		if len(targetMap) == 0 {
			res.RawModelCount += len(p.Models)
			continue
		}

		modelKeys := make([]string, 0, len(p.Models))
		for mk := range p.Models {
			modelKeys = append(modelKeys, mk)
		}
		sort.Strings(modelKeys)

		for _, mk := range modelKeys {
			res.RawModelCount++
			var m mdModel
			if err := json.Unmarshal(p.Models[mk], &m); err != nil {
				res.QuarantinedCount++
				continue
			}
			modelID := strings.TrimSpace(m.ID)
			if modelID == "" {
				modelID = mk
			}
			if len(m.Cost) == 0 {
				continue
			}

			parseCostMap := func(costMap map[string]json.RawMessage, contextMin int64) (StagedQuote, bool) {
				inR := ParseDecimalToMicrosPer1M(rawTokenToString(costMap["input"]), 6)
				outR := ParseDecimalToMicrosPer1M(rawTokenToString(costMap["output"]), 6)
				if inR.Kind == RateAbsent || outR.Kind == RateAbsent {
					return StagedQuote{}, false
				}
				if inR.Kind == RateInvalid || outR.Kind == RateInvalid || inR.Kind == RateOverflow || outR.Kind == RateOverflow {
					res.QuarantinedCount++
					return StagedQuote{}, false
				}
				if inR.Kind == RateDynamic || outR.Kind == RateDynamic {
					q := StagedQuote{
						SourceProviderID:      provKey,
						SourceModelID:         modelID,
						PricingSource:         "models_dev",
						ServiceTier:           "standard",
						ContextTierMinTokens:  contextMin,
						Currency:              "USD",
						Unit:                  "micros_per_1m_tokens",
						Status:                "unsupported",
						UnsupportedDimensions: []string{"dynamic_pricing"},
						Notes:                 "Dynamic/sentinel pricing in models.dev",
					}
					return q, true
				}

				crR := ParseDecimalToMicrosPer1M(rawTokenToString(costMap["cache_read"]), 6)
				cwR := ParseDecimalToMicrosPer1M(rawTokenToString(costMap["cache_write"]), 6)
				reasR := ParseDecimalToMicrosPer1M(rawTokenToString(costMap["reasoning"]), 6)

				var unsup []string
				for ck := range costMap {
					switch ck {
					case "input", "output", "cache_read", "cache_write", "reasoning", "context_over_200k", "tiers", "tier":
					default:
						unsup = append(unsup, ck)
					}
				}
				sort.Strings(unsup)

				// Generic models.dev `cache_write` applies ONLY to 5m; NEVER silently copy to 1h!
				cw5Supported := cwR.Kind == RatePresent || cwR.Kind == RateFree
				cw1Supported := false
				cw5Val := int64(0)
				if cw5Supported {
					cw5Val = cwR.MicrosPer1M
				}
				// F05: Distinguish explicit free cache_read ("0") from unavailable/missing cache_read!
				crSupported := crR.Kind == RatePresent || crR.Kind == RateFree
				crVal := int64(0)
				if crSupported {
					crVal = crR.MicrosPer1M
				}

				var reasPtr *int64
				reasMode := "inherit_output"
				if reasR.Kind == RatePresent || reasR.Kind == RateFree {
					v := reasR.MicrosPer1M
					reasPtr = &v
					reasMode = "explicit"
				}

				q := StagedQuote{
					SourceProviderID:        provKey,
					SourceModelID:           modelID,
					PricingSource:           "models_dev",
					ServiceTier:             "standard",
					ContextTierMinTokens:    contextMin,
					Currency:                "USD",
					Unit:                    "micros_per_1m_tokens",
					InputMicrosPer1M:        inR.MicrosPer1M,
					OutputMicrosPer1M:       outR.MicrosPer1M,
					CacheReadMicrosPer1M:    crVal,
					CacheWrite5mMicrosPer1M: cw5Val,
					CacheWrite1hMicrosPer1M: 0,
					ReasoningMicrosPer1M:    reasPtr,
					CacheReadSupported:      crSupported,
					CacheWrite5mSupported:   cw5Supported,
					CacheWrite1hSupported:   cw1Supported,
					ReasoningRateMode:       reasMode,
					UnsupportedDimensions:   unsup,
					Status:                  "active",
					Notes:                   fmt.Sprintf("models.dev %s/%s", provKey, modelID),
				}
				return q, true
			}

			var modelQuotes []StagedQuote
			if baseQ, ok := parseCostMap(m.Cost, 0); ok {
				modelQuotes = append(modelQuotes, baseQ)
			}

			// Support context tiers from `tiers[]` (preferred) and `context_over_200k`
			seenContextTiers := map[int64]bool{0: true}
			if tiersRaw, hasTiers := m.Cost["tiers"]; hasTiers {
				var tierList []map[string]json.RawMessage
				if err := json.Unmarshal(tiersRaw, &tierList); err == nil {
					for _, tm := range tierList {
						var td mdTierObj
						if err := json.Unmarshal(tm["tier"], &td); err != nil {
							continue
						}
						if strings.ToLower(td.Type) != "context" {
							continue
						}
						szStr := rawTokenToString(td.Size)
						sz, err := strconv.ParseInt(szStr, 10, 64)
						if err != nil || sz <= 0 || seenContextTiers[sz] {
							continue
						}
						if tq, ok := parseCostMap(tm, sz); ok {
							seenContextTiers[sz] = true
							modelQuotes = append(modelQuotes, tq)
						}
					}
				}
			}
			if over200Raw, hasOver := m.Cost["context_over_200k"]; hasOver && !seenContextTiers[200_000] {
				var overMap map[string]json.RawMessage
				if err := json.Unmarshal(over200Raw, &overMap); err == nil {
					if tq, ok := parseCostMap(overMap, 200_000); ok {
						seenContextTiers[200_000] = true
						modelQuotes = append(modelQuotes, tq)
					}
				}
			}

			// Fan out to verified local provider targets
			localProvs := make([]string, 0, len(targetMap))
			for lp := range targetMap {
				localProvs = append(localProvs, lp)
			}
			sort.Strings(localProvs)
			for _, lp := range localProvs {
				reason := targetMap[lp]
				for _, q := range modelQuotes {
					qc := q
					qc.LocalProviderID = lp
					qc.LocalModelID = modelID
					qc.MatchReason = reason
					qc.ContentDigest = computeQuoteDigest(qc)
					res.Quotes = append(res.Quotes, qc)
				}
			}
		}
	}

	return res, nil
}

// ParseOpenRouter parses https://openrouter.ai/api/v1/models using exact decimal arithmetic.
// OpenRouter expresses token rates in USD per 1 token (multiply by 10^12 -> micro-USD/1M).
// Flat request, image, audio and search charges are classified as unsupported dimensions
// and NEVER multiplied by token conversion factors.
func ParseOpenRouter(body []byte, discoveredUnpriced map[string]struct{}) (*ParseFeedResult, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, fmt.Errorf("openrouter response body is empty")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()

	var root struct {
		Data []struct {
			ID      string                     `json:"id"`
			Name    string                     `json:"name"`
			Pricing map[string]json.RawMessage `json:"pricing"`
		} `json:"data"`
	}
	if err := dec.Decode(&root); err != nil {
		return nil, fmt.Errorf("decode openrouter response: %w", err)
	}
	if len(root.Data) == 0 {
		return nil, fmt.Errorf("openrouter data[] is empty")
	}

	res := &ParseFeedResult{FeedID: "openrouter"}

	for _, item := range root.Data {
		res.RawModelCount++
		orID := strings.TrimSpace(item.ID)
		if orID == "" || len(item.Pricing) == 0 {
			continue
		}

		// Never strip :free, :beta, :extended or dated suffixes — keep exact IDs!
		promptR := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["prompt"]), 12)
		compR := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["completion"]), 12)
		if promptR.Kind == RateAbsent || compR.Kind == RateAbsent {
			continue
		}
		if promptR.Kind == RateInvalid || compR.Kind == RateInvalid || promptR.Kind == RateOverflow || compR.Kind == RateOverflow {
			res.QuarantinedCount++
			continue
		}

		var unsup []string
		for pk, pv := range item.Pricing {
			switch pk {
			case "prompt", "completion", "input_cache_read", "input_cache_write", "input_cache_write_1h", "internal_reasoning":
			default:
				// Record non-zero/non-empty flat/media dimensions without applying token scaling!
				valStr := rawTokenToString(pv)
				if valStr != "" && valStr != "0" && valStr != "0.0" && valStr != "[]" {
					unsup = append(unsup, pk)
				}
			}
		}
		sort.Strings(unsup)

		status := "active"
		notes := fmt.Sprintf("OpenRouter estimate from %s", orID)
		if promptR.Kind == RateDynamic || compR.Kind == RateDynamic {
			status = "unsupported"
			unsup = append(unsup, "dynamic_pricing")
			sort.Strings(unsup)
			notes = fmt.Sprintf("OpenRouter dynamic pricing sentinel (-1) on %s", orID)
		}

		crR := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["input_cache_read"]), 12)
		cw5R := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["input_cache_write"]), 12)
		cw1R := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["input_cache_write_1h"]), 12)
		reasR := ParseDecimalToMicrosPer1M(rawTokenToString(item.Pricing["internal_reasoning"]), 12)

		// F05: Distinguish explicit free input_cache_read ("0") from absent/unavailable!
		crSupported := crR.Kind == RatePresent || crR.Kind == RateFree
		crVal := int64(0)
		if crSupported {
			crVal = crR.MicrosPer1M
		}
		cw5Supported := cw5R.Kind == RatePresent || cw5R.Kind == RateFree
		cw5Val := int64(0)
		if cw5Supported {
			cw5Val = cw5R.MicrosPer1M
		}
		cw1Supported := cw1R.Kind == RatePresent || cw1R.Kind == RateFree
		cw1Val := int64(0)
		if cw1Supported {
			cw1Val = cw1R.MicrosPer1M
		}

		var reasPtr *int64
		reasMode := "inherit_output"
		if reasR.Kind == RatePresent || reasR.Kind == RateFree {
			v := reasR.MicrosPer1M
			reasPtr = &v
			reasMode = "explicit"
		}

		makeQuote := func(localProv, localModel, sourceKind, reason string) StagedQuote {
			q := StagedQuote{
				LocalProviderID:         localProv,
				LocalModelID:            localModel,
				SourceProviderID:        "openrouter",
				SourceModelID:           orID,
				PricingSource:           sourceKind,
				MatchReason:             reason,
				ServiceTier:             "standard",
				ContextTierMinTokens:    0,
				Currency:                "USD",
				Unit:                    "micros_per_1m_tokens",
				InputMicrosPer1M:        promptR.MicrosPer1M,
				OutputMicrosPer1M:       compR.MicrosPer1M,
				CacheReadMicrosPer1M:    crVal,
				CacheWrite5mMicrosPer1M: cw5Val,
				CacheWrite1hMicrosPer1M: cw1Val,
				ReasoningMicrosPer1M:    reasPtr,
				CacheReadSupported:      crSupported,
				CacheWrite5mSupported:   cw5Supported,
				CacheWrite1hSupported:   cw1Supported,
				ReasoningRateMode:       reasMode,
				UnsupportedDimensions:   unsup,
				Status:                  status,
				Notes:                   notes,
			}
			q.ContentDigest = computeQuoteDigest(q)
			return q
		}

		// 1. Always publish exact openrouter route quote under provider "openrouter"
		res.Quotes = append(res.Quotes, makeQuote("openrouter", orID, "openrouter_catalog", "exact_openrouter"))

		// 2. Publish verified explicit aliases for direct-provider fallback estimates
		if mapping, ok := explicitOpenRouterToLocalModel[strings.ToLower(orID)]; ok {
			for _, lp := range mapping.LocalProviders {
				srcKind := "openrouter_estimate"
				if lp == "openrouter" {
					srcKind = "openrouter_catalog"
				}
				res.Quotes = append(res.Quotes, makeQuote(lp, mapping.LocalModelID, srcKind, mapping.MatchReason))
			}
			continue
		}

		// 3. Also match exact vendor/model pairs if discovered in usage_events (without guessing or stripping suffixes!)
		if parts := strings.SplitN(orID, "/", 2); len(parts) == 2 {
			orVendor, orModel := strings.ToLower(parts[0]), parts[1]
			for localProv, mappedVendor := range providerToModelsDev {
				if mappedVendor != orVendor {
					continue
				}
				pairKey := localProv + "\x00" + strings.ToLower(orModel)
				if _, wanted := discoveredUnpriced[pairKey]; wanted {
					res.Quotes = append(res.Quotes, makeQuote(localProv, orModel, "openrouter_estimate", "exact_fallback_estimate"))
				}
			}
		}
	}

	return res, nil
}
