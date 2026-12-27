package engine

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ParsedHeaderQuota represents a single normalized quota window extracted from
// sanitized upstream HTTP response headers.
type ParsedHeaderQuota struct {
	WindowKind     string
	ModelScope     string
	Provenance     string
	UtilizationPct *float64
	RemainingPct   *float64
	RemainingUnits *int64
	LimitUnits     *int64
	UnitLabel      string
	ResetsAtMs     *int64
	RateLimited    bool
	WindowStatus   string
	WindowSeconds  *int64
}

const (
	unifiedHeaderPrefix = "anthropic-ratelimit-unified-"
	fiveHourSeconds     = int64(5 * 3600)
	sevenDaySeconds     = int64(7 * 24 * 3600)
	thirtyDaySeconds    = int64(30 * 24 * 3600)
)

// ParseQuotaHeaders is a pure parser that extracts both Anthropic unified quota
// windows (5h, 7d, monthly, and model-scoped variants) and generic request/token
// rate-limit pairs from sanitized response headers.
//
// Rules enforced:
//   - Unified 5h and 7d windows are parsed independently.
//   - Unified utilization must be a finite fraction in [0, 1]; stored as
//     utilization_pct = 100 * fraction with remaining_pct = 100 - utilization_pct.
//     Absent or malformed utilization stays nil (unknown).
//   - Unified rate_limited is derived solely from the window's own status header
//     ("rejected"), never from a response-wide HTTP 429 which cannot distinguish
//     which window is exhausted.
//   - Unix second reset timestamps are converted to epoch milliseconds; RFC3339
//     and epoch-millisecond timestamps are also supported.
//   - Generic request/token integer limit pairs remain separate with their own
//     window_kind and unit_label ("requests" / "tokens").
func ParseQuotaHeaders(safeHeaders map[string]string, httpStatus int) []ParsedHeaderQuota {
	if len(safeHeaders) == 0 {
		return nil
	}

	lower := make(map[string]string, len(safeHeaders))
	for k, v := range safeHeaders {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk != "" {
			lower[lk] = strings.TrimSpace(v)
		}
	}

	var out []ParsedHeaderQuota

	// 1. Parse Anthropic unified rate-limit windows independently.
	type unifiedRaw struct {
		utilRaw   string
		hasUtil   bool
		statusRaw string
		hasStatus bool
		resetRaw  string
		hasReset  bool
	}
	unifiedWindows := map[string]*unifiedRaw{}
	for k, v := range lower {
		if !strings.HasPrefix(k, unifiedHeaderPrefix) {
			continue
		}
		rest := strings.TrimPrefix(k, unifiedHeaderPrefix)
		var winKey, field string
		switch {
		case strings.HasSuffix(rest, "-utilization"):
			winKey = strings.TrimSuffix(rest, "-utilization")
			field = "utilization"
		case strings.HasSuffix(rest, "-status"):
			winKey = strings.TrimSuffix(rest, "-status")
			field = "status"
		case strings.HasSuffix(rest, "-reset"):
			winKey = strings.TrimSuffix(rest, "-reset")
			field = "reset"
		default:
			continue
		}
		winKey = strings.TrimSpace(winKey)
		if winKey == "" {
			continue
		}
		u := unifiedWindows[winKey]
		if u == nil {
			u = &unifiedRaw{}
			unifiedWindows[winKey] = u
		}
		switch field {
		case "utilization":
			u.utilRaw = v
			u.hasUtil = true
		case "status":
			u.statusRaw = strings.ToLower(v)
			u.hasStatus = true
		case "reset":
			u.resetRaw = v
			u.hasReset = true
		}
	}

	if len(unifiedWindows) > 0 {
		keys := make([]string, 0, len(unifiedWindows))
		for k := range unifiedWindows {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			oi, oj := unifiedSortOrder(keys[i]), unifiedSortOrder(keys[j])
			if oi != oj {
				return oi < oj
			}
			return keys[i] < keys[j]
		})

		for _, winKey := range keys {
			raw := unifiedWindows[winKey]
			kind, scope, winSec := classifyUnifiedWindow(winKey)

			var utilPtr, remPtr *float64
			if raw.hasUtil {
				if frac, ok := parseUnitFraction(raw.utilRaw); ok {
					uPct := math.Round(frac*10000.0) / 100.0
					rPct := math.Round((100.0-uPct)*100.0) / 100.0
					if rPct < 0 {
						rPct = 0
					}
					if rPct > 100 {
						rPct = 100
					}
					utilPtr = &uPct
					remPtr = &rPct
				}
			}

			var resetPtr *int64
			if raw.hasReset {
				if ms, ok := ParseQuotaResetMs(raw.resetRaw); ok {
					resetPtr = &ms
				}
			}

			status := ""
			if raw.hasStatus {
				status = strings.ToLower(strings.TrimSpace(raw.statusRaw))
			}

			// Emit if at least one usable field was parsed (valid utilization, status, or reset).
			// If utilization was malformed and no status/reset exists, emit nothing so we don't store noise.
			if utilPtr == nil && status == "" && resetPtr == nil {
				continue
			}

			out = append(out, ParsedHeaderQuota{
				WindowKind:     kind,
				ModelScope:     scope,
				Provenance:     "provider_reported",
				UtilizationPct: utilPtr,
				RemainingPct:   remPtr,
				RemainingUnits: nil,
				LimitUnits:     nil,
				UnitLabel:      "percent",
				ResetsAtMs:     resetPtr,
				// Only mark a specific unified window rejected when its own status says so.
				// Response-wide HTTP 429 cannot identify which window is exhausted.
				RateLimited:   status == "rejected",
				WindowStatus:  status,
				WindowSeconds: winSec,
			})
		}
	}

	// 2. Parse generic integer request/token limit pairs (kept strictly separate).
	type candidate struct {
		limitKey, remKey, resetKey, windowKind, unit string
	}
	candidates := []candidate{
		{"anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-reset", "rolling_tokens", "tokens"},
		{"anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-reset", "rolling_requests", "requests"},
		{"x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens", "rolling_tokens", "tokens"},
		{"x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests", "rolling_requests", "requests"},
	}
	for _, c := range candidates {
		limStr, hasLim := lower[c.limitKey]
		remStr, hasRem := lower[c.remKey]
		if !hasLim || !hasRem {
			continue
		}
		lim, err1 := strconv.ParseInt(limStr, 10, 64)
		rem, err2 := strconv.ParseInt(remStr, 10, 64)
		if err1 != nil || err2 != nil || lim <= 0 || rem < 0 {
			continue
		}
		util := math.Max(0, math.Min(100, float64(lim-rem)*100.0/float64(lim)))
		remPct := math.Max(0, math.Min(100, 100.0-util))
		limCopy := lim
		remCopy := rem
		var resetPtr *int64
		if rs := lower[c.resetKey]; rs != "" {
			if ms, ok := ParseQuotaResetMs(rs); ok {
				resetPtr = &ms
			}
		}
		out = append(out, ParsedHeaderQuota{
			WindowKind:     c.windowKind,
			ModelScope:     "*",
			Provenance:     "provider_reported",
			UtilizationPct: &util,
			RemainingPct:   &remPct,
			RemainingUnits: &remCopy,
			LimitUnits:     &limCopy,
			UnitLabel:      c.unit,
			ResetsAtMs:     resetPtr,
			RateLimited:    httpStatus == 429 || rem == 0,
		})
	}

	return out
}

func parseUnitFraction(raw string) (float64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	v, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	if v < 0 || v > 1 {
		return 0, false
	}
	return v, true
}

// ParseQuotaResetMs parses Unix seconds, Unix milliseconds, or RFC3339 timestamps
// into epoch milliseconds.
func ParseQuotaResetMs(raw string) (int64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	if num, err := strconv.ParseFloat(trimmed, 64); err == nil && !math.IsNaN(num) && !math.IsInf(num, 0) && num > 0 {
		// Seconds stay ~1e9 well past year 2200; milliseconds are ~1e12+.
		if num < 1e11 {
			return int64(math.Round(num * 1000.0)), true
		}
		return int64(math.Round(num)), true
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return t.UnixMilli(), true
	}
	if t, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return t.UnixMilli(), true
	}
	return 0, false
}

func unifiedSortOrder(winKey string) int {
	switch strings.ToLower(strings.ReplaceAll(winKey, "-", "_")) {
	case "5h":
		return 0
	case "7d":
		return 1
	case "monthly", "30d":
		return 2
	default:
		return 10
	}
}

func classifyUnifiedWindow(winKey string) (windowKind string, modelScope string, windowSeconds *int64) {
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(winKey), "-", "_"))
	sec5h := fiveHourSeconds
	sec7d := sevenDaySeconds
	sec30d := thirtyDaySeconds

	switch norm {
	case "5h", "five_hour":
		return "rolling_5h", "*", &sec5h
	case "7d", "seven_day", "weekly":
		return "rolling_7d", "*", &sec7d
	case "monthly", "30d", "month":
		return "rolling_monthly", "*", &sec30d
	}

	if strings.HasPrefix(norm, "7d_") {
		scope := strings.TrimPrefix(norm, "7d_")
		if scope != "" {
			return "rolling_7d", scope, &sec7d
		}
	}
	if strings.HasPrefix(norm, "5h_") {
		scope := strings.TrimPrefix(norm, "5h_")
		if scope != "" {
			return "rolling_5h", scope, &sec5h
		}
	}
	if strings.HasPrefix(norm, "monthly_") {
		scope := strings.TrimPrefix(norm, "monthly_")
		if scope != "" {
			return "rolling_monthly", scope, &sec30d
		}
	}

	return "unified_" + norm, "*", nil
}
