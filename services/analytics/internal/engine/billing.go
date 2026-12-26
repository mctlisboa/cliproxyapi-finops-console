package engine

import (
	"math/big"
	"sort"
	"strings"
	"time"
)

// LatencyBucketUpperBoundsMs defines fixed logarithmic upper bounds (ms) for accurate
// streaming P50/P95 percentile estimation across millions of events without holding raw rows.
var LatencyBucketUpperBoundsMs = []int64{
	50, 100, 200, 350, 500, 750, 1000, 1500, 2000, 3000,
	5000, 7500, 10000, 15000, 20000, 30000, 45000, 60000, 120000, 300000,
}

func LatencyBucketKey(ms int64) int64 {
	if ms < 0 {
		ms = 0
	}
	for _, b := range LatencyBucketUpperBoundsMs {
		if ms <= b {
			return b
		}
	}
	return 600000
}

func HistogramPercentile(hist map[int64]int64, p float64) int64 {
	var total int64
	keys := make([]int64, 0, len(hist))
	for k, c := range hist {
		if c > 0 {
			total += c
			keys = append(keys, k)
		}
	}
	if total == 0 {
		return 0
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	target := int64((p/100.0)*float64(total) + 0.999999)
	if target < 1 {
		target = 1
	}
	var cum int64
	for _, k := range keys {
		cum += hist[k]
		if cum >= target {
			return k
		}
	}
	return keys[len(keys)-1]
}

// BillingPeriodRecord represents a persisted billing period with optional confirmed invoice total.
type BillingPeriodRecord struct {
	ID                    string
	SubscriptionID        string
	PeriodStart           int64
	PeriodEnd             int64
	Status                string // "open" | "closed" | "reconciled"
	Currency              string
	BaseFeeMicros         int64
	OverageMicros         int64
	ConfirmedTotalMicros  *int64
	ConfirmedChargesSum   int64 // Sum of confirmed subscription_charges
	ConfirmedChargesCount int64 // Number of confirmed subscription_charges (distinguishes confirmed $0 from missing!)
}

type SubscriptionBillingSpec struct {
	ID               string
	BillingMode      string // "fixed_recurring" | "payg_metered" | "hybrid"
	Currency         string
	RecurringMicros  int64
	BillingFrequency string // "monthly" | "annual" | "weekly" | "metered"
	BillingAnchorDay int
	ActivatedAtMs    int64
	CancelledAtMs    *int64
	CostProvenance   string
}

type SubscriptionExpenditureBreakdown struct {
	Currency                  string
	ConfirmedMicros           int64 // Confirmed billing periods / charges overlapping [startMs, endMs]
	ConfiguredRecurringMicros int64 // Calendar-accrued recurring fee where no confirmed period exists
	MeteredPaygMicros         int64 // Populated by caller for PAYG metered consumption
	TotalActualMicros         int64
}

// calendarCycleBounds returns the exact UTC calendar [cycleStart, cycleEnd) containing t
// anchored to anchorDay (1..31, clamped to last day of short months like Feb 28/29).
func calendarCycleBounds(t time.Time, freq string, anchorDay int) (time.Time, time.Time) {
	u := t.UTC()
	if anchorDay < 1 {
		anchorDay = 1
	}
	if anchorDay > 31 {
		anchorDay = 31
	}

	switch strings.ToLower(strings.TrimSpace(freq)) {
	case "weekly":
		// 7-day UTC cycle aligned to Monday 00:00 UTC
		weekdayOffset := (int(u.Weekday()) + 6) % 7
		start := time.Date(u.Year(), u.Month(), u.Day()-weekdayOffset, 0, 0, 0, 0, time.UTC)
		return start, start.AddDate(0, 0, 7)
	case "annual", "yearly":
		d := clampDay(u.Year(), time.January, anchorDay)
		start := time.Date(u.Year(), time.January, d, 0, 0, 0, 0, time.UTC)
		if start.After(u) {
			d = clampDay(u.Year()-1, time.January, anchorDay)
			start = time.Date(u.Year()-1, time.January, d, 0, 0, 0, 0, time.UTC)
		}
		nextD := clampDay(start.Year()+1, start.Month(), anchorDay)
		end := time.Date(start.Year()+1, start.Month(), nextD, 0, 0, 0, 0, time.UTC)
		return start, end
	default:
		// Exact calendar month (handles 28-day Feb, 29-day leap Feb, 30-day Apr, 31-day Jan)
		d := clampDay(u.Year(), u.Month(), anchorDay)
		start := time.Date(u.Year(), u.Month(), d, 0, 0, 0, 0, time.UTC)
		if start.After(u) {
			prev := time.Date(u.Year(), u.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, -1, 0)
			d = clampDay(prev.Year(), prev.Month(), anchorDay)
			start = time.Date(prev.Year(), prev.Month(), d, 0, 0, 0, 0, time.UTC)
		}
		nextMonthBase := time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, 1, 0)
		nextD := clampDay(nextMonthBase.Year(), nextMonthBase.Month(), anchorDay)
		end := time.Date(nextMonthBase.Year(), nextMonthBase.Month(), nextD, 0, 0, 0, 0, time.UTC)
		return start, end
	}
}

func clampDay(year int, month time.Month, day int) int {
	last := time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
	if day > last {
		return last
	}
	return day
}

func prorateExactBig(amountMicros, overlapMs, cycleMs int64) int64 {
	if amountMicros == 0 || overlapMs <= 0 || cycleMs <= 0 {
		return 0
	}
	if overlapMs >= cycleMs {
		return amountMicros
	}
	neg := amountMicros < 0
	absAmt := amountMicros
	if neg {
		absAmt = -absAmt
	}
	num := new(big.Int).Mul(big.NewInt(absAmt), big.NewInt(overlapMs))
	den := big.NewInt(cycleMs)
	half := new(big.Int).Quo(den, big.NewInt(2))
	num.Add(num, half)
	res := new(big.Int).Quo(num, den).Int64()
	if neg {
		return -res
	}
	return res
}

type billingInterval struct{ start, end int64 }

// BillingPeriodSlice represents one individual billing period clipped to [windowStartMs, windowEndMs).
// Allocating costs independently per BillingPeriodSlice guarantees temporal consistency:
// summary(Jan) + summary(Feb) == summary(Jan..Feb) for every subscription, harness, and project.
type BillingPeriodSlice struct {
	PeriodStartMs             int64 // Intersection start with reporting window
	PeriodEndMs               int64 // Intersection end with reporting window
	FullPeriodStartMs         int64
	FullPeriodEndMs           int64
	Currency                  string
	HasConfirmedInvoice       bool   // True if invoice was explicitly confirmed (including confirmed $0.00!)
	IsFinalised               bool   // True when period is closed/past AND evaluated across its full billing cycle
	AllocationStatus          string // "finalised" | "provisional"
	ConfirmedMicros           int64
	ConfiguredRecurringMicros int64
	EstimatedPaygMicros       int64
	TotalActualMicros         int64
}

// ResolveSubscriptionPeriodSlices decomposes [windowStartMs, windowEndMs) into disjoint
// per-billing-period slices for a subscription so Hamilton allocation never crosses billing periods.
func ResolveSubscriptionPeriodSlices(
	sub SubscriptionBillingSpec,
	periods []BillingPeriodRecord,
	windowStartMs, windowEndMs int64,
) []BillingPeriodSlice {
	cur := sub.Currency
	if cur == "" {
		cur = "USD"
	}
	if windowEndMs <= windowStartMs {
		return nil
	}

	nowMs := time.Now().UTC().UnixMilli()
	var slices []BillingPeriodSlice
	var covered []billingInterval

	// 1. Explicit persisted billing_periods overlapping the window
	for _, p := range periods {
		ovStart := max64(p.PeriodStart, windowStartMs)
		ovEnd := min64(p.PeriodEnd, windowEndMs)
		if ovEnd <= ovStart {
			continue
		}
		cycleMs := p.PeriodEnd - p.PeriodStart
		if cycleMs <= 0 {
			continue
		}
		covered = append(covered, billingInterval{start: ovStart, end: ovEnd})

		fullCoverage := ovStart == p.PeriodStart && ovEnd == p.PeriodEnd
		periodClosed := p.Status == "closed" || p.Status == "reconciled" || nowMs >= p.PeriodEnd
		isFinal := fullCoverage && periodClosed
		allocStatus := "provisional"
		if isFinal {
			allocStatus = "finalised"
		}

		sl := BillingPeriodSlice{
			PeriodStartMs:     ovStart,
			PeriodEndMs:       ovEnd,
			FullPeriodStartMs: p.PeriodStart,
			FullPeriodEndMs:   p.PeriodEnd,
			Currency:          cur,
			IsFinalised:       isFinal,
			AllocationStatus:  allocStatus,
		}
		if p.ConfirmedTotalMicros != nil {
			sl.HasConfirmedInvoice = true
			sl.ConfirmedMicros = prorateExactBig(*p.ConfirmedTotalMicros, ovEnd-ovStart, cycleMs)
		} else if p.ConfirmedChargesCount > 0 {
			sl.HasConfirmedInvoice = true
			sl.ConfirmedMicros = prorateExactBig(p.ConfirmedChargesSum, ovEnd-ovStart, cycleMs)
		} else if sub.BillingMode != "payg_metered" {
			sl.ConfiguredRecurringMicros = prorateExactBig(p.BaseFeeMicros+p.OverageMicros, ovEnd-ovStart, cycleMs)
		}
		sl.TotalActualMicros = sl.ConfirmedMicros + sl.ConfiguredRecurringMicros
		slices = append(slices, sl)
	}

	// 2. Uncovered portions of the subscription's active window decomposed by exact calendar cycles
	effStart := windowStartMs
	effEnd := windowEndMs
	if sub.BillingMode != "payg_metered" {
		if sub.ActivatedAtMs > 0 && sub.ActivatedAtMs > effStart {
			effStart = sub.ActivatedAtMs
		}
		if sub.CancelledAtMs != nil && *sub.CancelledAtMs < effEnd {
			effEnd = *sub.CancelledAtMs
		}
	}

	if effEnd > effStart {
		cursor := time.UnixMilli(effStart).UTC()
		endTime := time.UnixMilli(effEnd).UTC()
		for cursor.Before(endTime) {
			cStart, cEnd := calendarCycleBounds(cursor, sub.BillingFrequency, sub.BillingAnchorDay)
			cStartMs := cStart.UnixMilli()
			cEndMs := cEnd.UnixMilli()
			if cEndMs <= cStartMs {
				break
			}
			ovStart := max64(cStartMs, effStart)
			ovEnd := min64(cEndMs, effEnd)
			if ovEnd > ovStart {
				uncovered := subtractCoveredIntervals(ovStart, ovEnd, covered)
				for _, seg := range uncovered {
					var cfgMicros int64
					if sub.BillingMode != "payg_metered" && sub.RecurringMicros > 0 {
						cfgMicros = prorateExactBig(sub.RecurringMicros, seg.end-seg.start, cEndMs-cStartMs)
					}
					fullCov := seg.start == cStartMs && seg.end == cEndMs
					isFinal := fullCov && nowMs >= cEndMs
					allocSt := "provisional"
					if isFinal {
						allocSt = "finalised"
					}
					slices = append(slices, BillingPeriodSlice{
						PeriodStartMs:             seg.start,
						PeriodEndMs:               seg.end,
						FullPeriodStartMs:         cStartMs,
						FullPeriodEndMs:           cEndMs,
						Currency:                  cur,
						IsFinalised:               isFinal,
						AllocationStatus:          allocSt,
						ConfiguredRecurringMicros: cfgMicros,
						TotalActualMicros:         cfgMicros,
					})
				}
			}
			cursor = cEnd
		}
	}

	sort.Slice(slices, func(i, j int) bool { return slices[i].PeriodStartMs < slices[j].PeriodStartMs })
	return slices
}

func subtractCoveredIntervals(start, end int64, covered []billingInterval) []billingInterval {
	if end <= start {
		return nil
	}
	var segs []billingInterval
	for _, c := range covered {
		s := max64(c.start, start)
		e := min64(c.end, end)
		if e > s {
			segs = append(segs, billingInterval{start: s, end: e})
		}
	}
	if len(segs) == 0 {
		return []billingInterval{{start: start, end: end}}
	}
	sort.Slice(segs, func(i, j int) bool { return segs[i].start < segs[j].start })
	var out []billingInterval
	cursor := start
	for _, seg := range segs {
		if seg.start > cursor {
			out = append(out, billingInterval{start: cursor, end: seg.start})
		}
		if seg.end > cursor {
			cursor = seg.end
		}
	}
	if cursor < end {
		out = append(out, billingInterval{start: cursor, end: end})
	}
	return out
}

// ComputeSubscriptionExpenditure calculates exact calendar-accurate expenditure over [windowStartMs, windowEndMs]
// by summing ResolveSubscriptionPeriodSlices so period-level and window-level totals are always identical.
func ComputeSubscriptionExpenditure(
	sub SubscriptionBillingSpec,
	periods []BillingPeriodRecord,
	windowStartMs, windowEndMs int64,
) SubscriptionExpenditureBreakdown {
	cur := sub.Currency
	if cur == "" {
		cur = "USD"
	}
	res := SubscriptionExpenditureBreakdown{Currency: cur}
	for _, sl := range ResolveSubscriptionPeriodSlices(sub, periods, windowStartMs, windowEndMs) {
		res.ConfirmedMicros += sl.ConfirmedMicros
		res.ConfiguredRecurringMicros += sl.ConfiguredRecurringMicros
		res.MeteredPaygMicros += sl.EstimatedPaygMicros
		res.TotalActualMicros += sl.TotalActualMicros
	}
	return res
}

func subtractCoveredMs(start, end int64, covered []billingInterval) int64 {
	if end <= start {
		return 0
	}
	// Collect and merge overlapping covered segments clipped to [start, end]
	type seg struct{ s, e int64 }
	var segs []seg
	for _, c := range covered {
		s := max64(c.start, start)
		e := min64(c.end, end)
		if e > s {
			segs = append(segs, seg{s: s, e: e})
		}
	}
	if len(segs) == 0 {
		return end - start
	}
	sort.Slice(segs, func(i, j int) bool { return segs[i].s < segs[j].s })
	var coveredTotal int64
	curS, curE := segs[0].s, segs[0].e
	for i := 1; i < len(segs); i++ {
		if segs[i].s <= curE {
			if segs[i].e > curE {
				curE = segs[i].e
			}
		} else {
			coveredTotal += curE - curS
			curS, curE = segs[i].s, segs[i].e
		}
	}
	coveredTotal += curE - curS
	rem := (end - start) - coveredTotal
	if rem < 0 {
		return 0
	}
	return rem
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}
