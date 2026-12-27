package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/engine"
	"github.com/cliproxyapi-finops/analytics/internal/pricing"
)

var (
	ErrRepriceJobNotFound     = errors.New("reprice job not found")
	ErrPreviewStale           = errors.New("pricing schedules, event population, or confirmed invoices changed since preview")
	ErrPreviewRequired        = errors.New("preview_digest is required for new repricing jobs; run POST /api/v1/pricing/reprice/preview first")
	ErrRepriceRequestEmpty    = errors.New("reprice request body is required; supply preview_digest for a new job or job_id to resume")
	ErrRepriceSnapshotMissing = errors.New("reprice job is missing its pinned pricing snapshot and cannot safely resume")
)

type PricingScheduleResponseDTO struct {
	ID                      string   `json:"id"`
	ProviderID              string   `json:"provider_id"`
	ModelID                 string   `json:"model_id"`
	SourceProviderID        string   `json:"source_provider_id"`
	SourceModelID           string   `json:"source_model_id"`
	MatchReason             string   `json:"match_reason"`
	Unit                    string   `json:"unit"`
	ServiceTier             string   `json:"service_tier"`
	ContextTierMinTokens    int64    `json:"context_tier_min_tokens"`
	Currency                string   `json:"currency"`
	InputMicrosPer1M        int64    `json:"input_micros_per_1m"`
	OutputMicrosPer1M       int64    `json:"output_micros_per_1m"`
	CacheReadMicrosPer1M    int64    `json:"cache_read_micros_per_1m"`
	CacheWrite5mMicrosPer1M int64    `json:"cache_write_5m_micros_per_1m"`
	CacheWrite1hMicrosPer1M int64    `json:"cache_write_1h_micros_per_1m"`
	ReasoningMicrosPer1M    *int64   `json:"reasoning_micros_per_1m"`
	EffectiveFromMs         int64    `json:"effective_from_ms"`
	EffectiveToMs           *int64   `json:"effective_to_ms"`
	PricingSource           string   `json:"pricing_source"`
	Version                 int      `json:"version"`
	ObservedAtMs            *int64   `json:"observed_at_ms"`
	ValidatedAtMs           *int64   `json:"validated_at_ms"`
	IsLegacyBaseline        bool     `json:"is_legacy_baseline"`
	CacheReadSupported      bool     `json:"cache_read_supported"`
	CacheWrite5mSupported   bool     `json:"cache_write_5m_supported"`
	CacheWrite1hSupported   bool     `json:"cache_write_1h_supported"`
	ReasoningRateMode       string   `json:"reasoning_rate_mode"`
	UnsupportedDimensions   []string `json:"unsupported_dimensions"`
	Status                  string   `json:"status"`
	FreshnessStatus         string   `json:"freshness_status"` // fresh | stale | override | legacy_baseline | unsupported | superseded | retired
	Notes                   string   `json:"notes"`
}

type UnpricedObservedModelDTO struct {
	ProviderID    string `json:"provider_id"`
	ModelID       string `json:"model_id"`
	Requests      int64  `json:"requests"`
	TotalTokens   int64  `json:"total_tokens"`
	FirstSeenAtMs int64  `json:"first_seen_at_ms"`
	LastSeenAtMs  int64  `json:"last_seen_at_ms"`
}

type RepriceRequestDTO struct {
	JobID                string `json:"job_id,omitempty"`
	ProviderID           string `json:"provider_id,omitempty"`
	ModelID              string `json:"model_id,omitempty"`
	StartMs              *int64 `json:"start_ms,omitempty"`
	EndMs                *int64 `json:"end_ms,omitempty"`
	AllowCurrentEstimate bool   `json:"allow_current_estimate,omitempty"`
	Reason               string `json:"reason,omitempty"`
	PreviewDigest        string `json:"preview_digest,omitempty"`
	MaxEventID           *int64 `json:"max_event_id,omitempty"`
	MaxBatches           int    `json:"-"` // internal test hook for deterministic crash-recovery simulation
}

type RepriceCurrencyImpact struct {
	OldMicros   int64 `json:"old_micros"`
	NewMicros   int64 `json:"new_micros"`
	DeltaMicros int64 `json:"delta_micros"`
}

type RepricePreviewResponse struct {
	PreviewDigest           string                           `json:"preview_digest"`
	MaxEventID              int64                            `json:"max_event_id"`
	ScannedEvents           int64                            `json:"scanned_events"`
	AffectedEvents          int64                            `json:"affected_events"`
	ExcludedClosedEvents    int64                            `json:"excluded_closed_events"`
	ExpiredRawBucketsNotice bool                             `json:"expired_raw_buckets_preserved"`
	EarliestEventMs         *int64                           `json:"earliest_event_ms"`
	LatestEventMs           *int64                           `json:"latest_event_ms"`
	ByCurrency              map[string]RepriceCurrencyImpact `json:"by_currency"`
	AffectedSubscriptions   []string                         `json:"affected_subscriptions"`
	AffectedHarnesses       []string                         `json:"affected_harnesses"`
	UsesCurrentEstimate     bool                             `json:"uses_current_estimate"`
}

type RepriceJobDTO struct {
	ID                   string           `json:"id"`
	Status               string           `json:"status"`
	ProviderFilter       string           `json:"provider_filter"`
	ModelFilter          string           `json:"model_filter"`
	StartMs              *int64           `json:"start_ms"`
	EndMs                *int64           `json:"end_ms"`
	AllowCurrentEstimate bool             `json:"allow_current_estimate"`
	Reason               string           `json:"reason"`
	PreviewDigest        string           `json:"preview_digest"`
	MaxEventID           int64            `json:"max_event_id"`
	LastEventID          int64            `json:"last_event_id"`
	MinAffectedBucket    *int64           `json:"min_affected_bucket"`
	AffectedEvents       int64            `json:"affected_events"`
	UpdatedEvents        int64            `json:"updated_events"`
	ExcludedClosedEvents int64            `json:"excluded_closed_events"`
	OldTotals            map[string]int64 `json:"old_totals"`
	NewTotals            map[string]int64 `json:"new_totals"`
	CreatedAtMs          int64            `json:"created_at_ms"`
	RollupsRebuiltAtMs   *int64           `json:"rollups_rebuilt_at_ms"`
	CompletedAtMs        *int64           `json:"completed_at_ms"`
	LastError            string           `json:"last_error"`
}

type sqlQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func (s *Server) StartPricingSync(ctx context.Context) {
	if s.pricingSyncer != nil {
		s.pricingSyncer.Start(ctx)
	}
}

func (s *Server) PricingSyncer() *pricing.Syncer {
	return s.pricingSyncer
}

func (s *Server) SetClock(fn func() time.Time) {
	if fn != nil {
		s.clock = fn
		if s.pricingSyncer != nil {
			s.pricingSyncer.SetClock(fn)
		}
	}
}

func (s *Server) nowMs() int64 {
	if s.clock != nil {
		return s.clock().UnixMilli()
	}
	return time.Now().UTC().UnixMilli()
}

func (s *Server) staleAfterMs() int64 {
	if s.pricingSyncer != nil {
		return s.pricingSyncer.StaleAfterMs()
	}
	return (48 * time.Hour).Milliseconds()
}

func computeScheduleFreshness(sc engine.PricingSchedule, nowMs, staleAfterMs int64) string {
	if sc.Status == "retired" {
		return "retired"
	}
	if sc.Status == "superseded" || (sc.EffectiveTo != nil && *sc.EffectiveTo <= nowMs) {
		return "superseded"
	}
	if sc.Status == "unsupported" || sc.Status == "quarantined" {
		return sc.Status
	}
	if sc.PricingSource == "custom_override" {
		return "override"
	}
	if sc.IsLegacyBaseline || sc.PricingSource == "legacy_seed" {
		return "legacy_baseline"
	}
	if sc.ValidatedAt == nil || nowMs-*sc.ValidatedAt > staleAfterMs {
		return "stale"
	}
	return "fresh"
}

// isScheduleFreshAt evaluates whether a pricing schedule was fresh at reference time refMs (F04).
// Historical closed versions are evaluated as of their active window (not punished simply because wall-clock time passed!).
func isScheduleFreshAt(sc *engine.PricingSchedule, refMs, staleAfterMs int64) bool {
	if sc == nil {
		return false
	}
	if sc.PricingSource == "custom_override" {
		return true
	}
	if sc.IsLegacyBaseline || sc.PricingSource == "legacy_seed" || sc.PricingSource == "official_vendor_list" {
		return false
	}
	if sc.ValidatedAt == nil {
		return false
	}
	// If validated at or after refMs, or within staleAfterMs before refMs, it was fresh at refMs!
	if *sc.ValidatedAt >= refMs {
		return true
	}
	return refMs-*sc.ValidatedAt <= staleAfterMs
}

func schedulePrecedenceRank(sc *engine.PricingSchedule, refMs, staleAfterMs int64) int {
	if sc.Status == "unsupported" || sc.Status == "quarantined" {
		return 0
	}
	// For closed historical versions, evaluate freshness at the end of their validity window
	// so valid historical tariffs never decay into stale simply because time passes (F04).
	evalRef := refMs
	if sc.EffectiveTo != nil && *sc.EffectiveTo < evalRef {
		evalRef = *sc.EffectiveTo
	}
	fresh := isScheduleFreshAt(sc, evalRef, staleAfterMs)
	switch sc.PricingSource {
	case "custom_override":
		return 100
	case "models_dev":
		if fresh {
			return 80
		}
		return 50
	case "openrouter_catalog":
		if fresh {
			return 75
		}
		return 45
	case "openrouter_estimate":
		if fresh {
			return 60
		}
		return 40
	case "legacy_seed", "official_vendor_list":
		return 20
	default:
		return 30
	}
}

func isBetterScheduleWithFreshness(cand, best *engine.PricingSchedule, serviceTier string, refMs, staleAfterMs int64) bool {
	if best == nil {
		return true
	}
	candRank := schedulePrecedenceRank(cand, refMs, staleAfterMs)
	bestRank := schedulePrecedenceRank(best, refMs, staleAfterMs)
	if candRank != bestRank {
		return candRank > bestRank
	}
	candExactTier := cand.ServiceTier == serviceTier
	bestExactTier := best.ServiceTier == serviceTier
	if candExactTier != bestExactTier {
		return candExactTier
	}
	if cand.ContextTierMinTokens != best.ContextTierMinTokens {
		return cand.ContextTierMinTokens > best.ContextTierMinTokens
	}
	if cand.EffectiveFrom != best.EffectiveFrom {
		return cand.EffectiveFrom > best.EffectiveFrom
	}
	if cand.Version != best.Version {
		return cand.Version > best.Version
	}
	return cand.ID > best.ID
}

// matchScheduleAt resolves the best applicable pricing schedule using strict half-open intervals [effective_from, effective_to).
// Retired schedules that were valid during [effective_from, effective_to) remain resolvable for historical events
// inside their validity window, while quarantined schedules are always excluded.
func matchScheduleAt(
	schedules []engine.PricingSchedule,
	providerID, modelID, serviceTier string,
	inputTokens, requestedAtMs, evalRefMs, staleAfterMs int64,
	allowCurrentEstimate bool,
) *engine.PricingSchedule {
	var best *engine.PricingSchedule
	for i := range schedules {
		sc := &schedules[i]
		if sc.Status == "quarantined" {
			continue
		}
		if !strings.EqualFold(sc.ProviderID, providerID) || !strings.EqualFold(sc.ModelID, modelID) {
			continue
		}
		// Strict half-open interval: [EffectiveFrom, EffectiveTo)
		if sc.EffectiveFrom > requestedAtMs {
			continue
		}
		if sc.EffectiveTo != nil && *sc.EffectiveTo <= requestedAtMs {
			continue
		}
		if sc.ContextTierMinTokens > inputTokens {
			continue
		}
		if sc.ServiceTier != serviceTier && sc.ServiceTier != "standard" {
			continue
		}
		if isBetterScheduleWithFreshness(sc, best, serviceTier, evalRefMs, staleAfterMs) {
			best = sc
		}
	}
	if best != nil || !allowCurrentEstimate {
		return best
	}
	// Explicit historical estimate fallback: select currently active quote when no historical rate existed
	for i := range schedules {
		sc := &schedules[i]
		if sc.Status != "active" || sc.EffectiveTo != nil {
			continue
		}
		if !strings.EqualFold(sc.ProviderID, providerID) || !strings.EqualFold(sc.ModelID, modelID) {
			continue
		}
		if sc.ContextTierMinTokens > inputTokens {
			continue
		}
		if sc.ServiceTier != serviceTier && sc.ServiceTier != "standard" {
			continue
		}
		if isBetterScheduleWithFreshness(sc, best, serviceTier, evalRefMs, staleAfterMs) {
			best = sc
		}
	}
	return best
}

func (s *Server) handlePricingSyncStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.pricingSyncer.GetStatus(r.Context()))
}

func (s *Server) handleTriggerPricingSync(w http.ResponseWriter, r *http.Request) {
	run, err := s.pricingSyncer.SyncNow(r.Context(), "manual")
	if err != nil {
		if errors.Is(err, pricing.ErrSyncAlreadyRunning) {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, run)
}

func (s *Server) handleListPricingSyncRuns(w http.ResponseWriter, r *http.Request) {
	limit := int(parseInt64Query(r, "limit", 20))
	writeJSON(w, http.StatusOK, map[string]any{"runs": s.pricingSyncer.ListRuns(r.Context(), limit)})
}

// loadClosedBillingIntervals returns all protected (closed, reconciled, or confirmed-invoice) billing intervals.
// F03: NEVER swallows DB errors! Failure to verify invoice protection aborts repricing immediately.
func (s *Server) loadClosedBillingIntervals(ctx context.Context, q sqlQueryer) (map[string][][2]int64, []string, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT id, subscription_id, period_start, period_end, status, COALESCE(confirmed_total_micros, -1)
		FROM billing_periods
		WHERE status IN ('closed', 'reconciled') OR confirmed_total_micros IS NOT NULL
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, nil, fmt.Errorf("load protected billing periods: %w", err)
	}
	defer rows.Close()
	out := map[string][][2]int64{}
	var fpParts []string
	for rows.Next() {
		var id, subID, status string
		var ps, pe, conf int64
		if err := rows.Scan(&id, &subID, &ps, &pe, &status, &conf); err != nil {
			return nil, nil, fmt.Errorf("scan protected billing period: %w", err)
		}
		out[subID] = append(out[subID], [2]int64{ps, pe})
		fpParts = append(fpParts, fmt.Sprintf("%s:%s:%d:%d:%s:%d", id, subID, ps, pe, status, conf))
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("iterate protected billing periods: %w", err)
	}
	return out, fpParts, nil
}

func isInClosedBillingPeriod(closed map[string][][2]int64, subID string, ts int64) bool {
	if subID == "" {
		return false
	}
	for _, iv := range closed[subID] {
		if ts >= iv[0] && ts < iv[1] {
			return true
		}
	}
	return false
}

func hashPopulationEvent(h hash.Hash, id, reqAt int64, prov, mod, subID, status, cur string, micros sql.NullInt64) {
	mStr := "null"
	if micros.Valid {
		mStr = strconv.FormatInt(micros.Int64, 10)
	}
	_, _ = fmt.Fprintf(h, "%d|%d|%s|%s|%s|%s|%s|%s\n", id, reqAt, prov, mod, subID, status, cur, mStr)
}

func filterSchedulesForPopulation(allSchedules []engine.PricingSchedule, observedPairs map[string]struct{}) []engine.PricingSchedule {
	out := make([]engine.PricingSchedule, 0, len(allSchedules))
	for _, sc := range allSchedules {
		if sc.Status == "quarantined" {
			continue
		}
		key := strings.ToLower(sc.ProviderID) + "\x00" + strings.ToLower(sc.ModelID)
		if _, ok := observedPairs[key]; ok {
			out = append(out, sc)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ID != out[j].ID {
			return out[i].ID < out[j].ID
		}
		return out[i].Version < out[j].Version
	})
	return out
}

// computeRepricePreviewDigest binds repricing confirmation strictly to the exact previewed
// filter scope, bounded event population (max_event_id + event state hash), pinned pricing
// schedule versions/intervals, and protected billing period state (RC01 & RC02).
func computeRepricePreviewDigest(
	req RepriceRequestDTO,
	maxEventID int64,
	scannedEvents int64,
	populationHashHex string,
	pinnedSchedules []engine.PricingSchedule,
	closedFP []string,
) string {
	h := sha256.New()
	sStr := "nil"
	if req.StartMs != nil {
		sStr = strconv.FormatInt(*req.StartMs, 10)
	}
	eStr := "nil"
	if req.EndMs != nil {
		eStr = strconv.FormatInt(*req.EndMs, 10)
	}
	_, _ = fmt.Fprintf(h, "scope|%s|%s|%s|%s|%t|max=%d|cnt=%d|pop=%s\n",
		req.ProviderID, req.ModelID, sStr, eStr, req.AllowCurrentEstimate,
		maxEventID, scannedEvents, populationHashHex)

	sParts := make([]string, 0, len(pinnedSchedules))
	for _, sc := range pinnedSchedules {
		if sc.Status == "quarantined" {
			continue
		}
		toStr := "nil"
		if sc.EffectiveTo != nil {
			toStr = strconv.FormatInt(*sc.EffectiveTo, 10)
		}
		reasStr := "nil"
		if sc.ReasoningMicrosPer1M != nil {
			reasStr = strconv.FormatInt(*sc.ReasoningMicrosPer1M, 10)
		}
		sParts = append(sParts, fmt.Sprintf("%s|%s|%s|%s|%d|%d|%d|%s|%s|%s|%d|%d|%d|%d|%d|%s|%t|%t|%t|%s",
			sc.ID, sc.ProviderID, sc.ModelID, sc.ServiceTier, sc.ContextTierMinTokens, sc.Version,
			sc.EffectiveFrom, toStr, sc.Status, sc.Currency,
			sc.InputMicrosPer1M, sc.OutputMicrosPer1M, sc.CacheReadMicrosPer1M,
			sc.CacheWrite5mMicrosPer1M, sc.CacheWrite1hMicrosPer1M, reasStr,
			sc.CacheReadSupported, sc.CacheWrite5mSupported, sc.CacheWrite1hSupported, sc.PricingSource))
	}
	sort.Strings(sParts)
	for _, sp := range sParts {
		_, _ = fmt.Fprintln(h, sp)
	}
	cpCopy := append([]string(nil), closedFP...)
	sort.Strings(cpCopy)
	for _, cp := range cpCopy {
		_, _ = fmt.Fprintln(h, "closed|"+cp)
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func validateRepriceRequestFields(req RepriceRequestDTO) error {
	if req.StartMs != nil && req.EndMs != nil && *req.EndMs <= *req.StartMs {
		return errors.New("end_ms must be greater than start_ms")
	}
	if req.MaxEventID != nil && *req.MaxEventID < 0 {
		return errors.New("max_event_id must be non-negative")
	}
	return nil
}

func decodeOptionalRepriceRequest(w http.ResponseWriter, r *http.Request) (RepriceRequestDTO, error) {
	var req RepriceRequestDTO
	if r.Body == nil {
		return req, nil
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		if errors.Is(err, io.EOF) {
			return req, nil
		}
		return req, fmt.Errorf("invalid reprice request JSON: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return req, errors.New("invalid reprice request JSON: unexpected trailing content")
	}
	if err := validateRepriceRequestFields(req); err != nil {
		return req, err
	}
	return req, nil
}

// decodeRequiredRepriceRequest enforces RC01: execution requests MUST include a non-empty JSON body
// containing either a persisted job_id (resume) or a preview_digest (new job).
func decodeRequiredRepriceRequest(w http.ResponseWriter, r *http.Request) (RepriceRequestDTO, error) {
	var req RepriceRequestDTO
	if r.Body == nil {
		return req, ErrRepriceRequestEmpty
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		if errors.Is(err, io.EOF) {
			return req, ErrRepriceRequestEmpty
		}
		return req, fmt.Errorf("invalid reprice request JSON: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return req, errors.New("invalid reprice request JSON: unexpected trailing content")
	}
	if err := validateRepriceRequestFields(req); err != nil {
		return req, err
	}
	if strings.TrimSpace(req.JobID) == "" && strings.TrimSpace(req.PreviewDigest) == "" {
		return req, ErrPreviewRequired
	}
	return req, nil
}

func (s *Server) handlePreviewReprice(w http.ResponseWriter, r *http.Request) {
	req, decErr := decodeOptionalRepriceRequest(w, r)
	if decErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": decErr.Error()})
		return
	}
	preview, err := s.computeRepricePreview(r.Context(), req)
	if err != nil {
		internalError(w, "preview reprice", err)
		return
	}
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) computeRepricePreview(ctx context.Context, req RepriceRequestDTO) (*RepricePreviewResponse, error) {
	allSchedules, err := s.loadPricingSchedulesErr(ctx)
	if err != nil {
		return nil, err
	}
	closedPeriods, closedFP, err := s.loadClosedBillingIntervals(ctx, s.store.SQL)
	if err != nil {
		return nil, err
	}
	staleAfter := s.staleAfterMs()

	where := []string{"1=1"}
	args := []any{}
	if req.ProviderID != "" && req.ProviderID != "all" {
		where = append(where, "provider_id = ?")
		args = append(args, req.ProviderID)
	}
	if req.ModelID != "" && req.ModelID != "all" {
		where = append(where, "executed_model = ?")
		args = append(args, req.ModelID)
	}
	if req.StartMs != nil {
		where = append(where, "requested_at >= ?")
		args = append(args, *req.StartMs)
	}
	if req.EndMs != nil {
		where = append(where, "requested_at < ?")
		args = append(args, *req.EndMs)
	}
	if req.MaxEventID != nil {
		where = append(where, "id <= ?")
		args = append(args, *req.MaxEventID)
	}

	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT id, provider_id, executed_model, service_tier, requested_at, failed, token_quality,
		       COALESCE(subscription_id,''), COALESCE(harness_id,''),
		       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
		       output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
		       COALESCE(api_equiv_currency,'USD'), api_equiv_micros, pricing_status
		FROM usage_events
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY id ASC
	`), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	resp := &RepricePreviewResponse{
		ByCurrency:            map[string]RepriceCurrencyImpact{},
		AffectedSubscriptions: []string{},
		AffectedHarnesses:     []string{},
		UsesCurrentEstimate:   req.AllowCurrentEstimate,
	}
	subSet := map[string]bool{}
	hSet := map[string]bool{}
	observedPairs := map[string]struct{}{}
	popHash := sha256.New()

	for rows.Next() {
		var (
			id, reqAt, inU, cR, cw5, cw1, outNR, reas, uncl, tot int64
			prov, mod, tier, tokQ, subID, hID, oldCur, oldStatus string
			failedInt                                            int
			oldMicros                                            sql.NullInt64
		)
		if err := rows.Scan(&id, &prov, &mod, &tier, &reqAt, &failedInt, &tokQ, &subID, &hID,
			&inU, &cR, &cw5, &cw1, &outNR, &reas, &uncl, &tot, &oldCur, &oldMicros, &oldStatus); err != nil {
			return nil, fmt.Errorf("scan preview usage_event: %w", err)
		}
		resp.ScannedEvents++
		if id > resp.MaxEventID {
			resp.MaxEventID = id
		}
		observedPairs[strings.ToLower(prov)+"\x00"+strings.ToLower(mod)] = struct{}{}
		hashPopulationEvent(popHash, id, reqAt, prov, mod, subID, oldStatus, oldCur, oldMicros)

		if isInClosedBillingPeriod(closedPeriods, subID, reqAt) {
			resp.ExcludedClosedEvents++
			continue
		}
		b := engine.CanonicalTokenBreakdown{
			Quality:               engine.TokenQuality(tokQ),
			InputUncachedTokens:   inU,
			CacheReadTokens:       cR,
			CacheWrite5mTokens:    cw5,
			CacheWrite1hTokens:    cw1,
			OutputNonReasonTokens: outNR,
			ReasoningTokens:       reas,
			UnclassifiedTokens:    uncl,
			TotalTokens:           tot,
		}
		sched := matchScheduleAt(allSchedules, prov, mod, tier, inU+cR, reqAt, reqAt, staleAfter, req.AllowCurrentEstimate)
		priced := engine.PriceEvent(b, sched, failedInt != 0)

		oldVal := int64(0)
		if oldMicros.Valid {
			oldVal = oldMicros.Int64
		}
		newVal := int64(0)
		if priced.Micros != nil {
			newVal = *priced.Micros
		}
		changed := oldStatus != string(priced.Status) || (oldMicros.Valid != (priced.Micros != nil)) || oldVal != newVal || oldCur != priced.Currency
		if !changed {
			continue
		}
		resp.AffectedEvents++
		if resp.EarliestEventMs == nil || reqAt < *resp.EarliestEventMs {
			v := reqAt
			resp.EarliestEventMs = &v
		}
		if resp.LatestEventMs == nil || reqAt > *resp.LatestEventMs {
			v := reqAt
			resp.LatestEventMs = &v
		}
		if subID != "" {
			subSet[subID] = true
		}
		if hID != "" {
			hSet[hID] = true
		}
		if oldMicros.Valid {
			imp := resp.ByCurrency[oldCur]
			imp.OldMicros += oldVal
			imp.DeltaMicros = imp.NewMicros - imp.OldMicros
			resp.ByCurrency[oldCur] = imp
		}
		if priced.Micros != nil {
			newCur := priced.Currency
			if newCur == "" {
				newCur = "USD"
			}
			imp := resp.ByCurrency[newCur]
			imp.NewMicros += newVal
			imp.DeltaMicros = imp.NewMicros - imp.OldMicros
			resp.ByCurrency[newCur] = imp
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate preview usage_events: %w", err)
	}

	pinnedSchedules := filterSchedulesForPopulation(allSchedules, observedPairs)
	popHex := hex.EncodeToString(popHash.Sum(nil))
	resp.PreviewDigest = computeRepricePreviewDigest(req, resp.MaxEventID, resp.ScannedEvents, popHex, pinnedSchedules, closedFP)

	var minRollup, minRaw sql.NullInt64
	if err := s.store.SQL.QueryRowContext(ctx, `SELECT MIN(bucket_start) FROM usage_rollups_hourly`).Scan(&minRollup); err != nil {
		return nil, fmt.Errorf("preview check min rollup bucket: %w", err)
	}
	if err := s.store.SQL.QueryRowContext(ctx, `SELECT MIN(requested_at) FROM usage_events`).Scan(&minRaw); err != nil {
		return nil, fmt.Errorf("preview check min raw event: %w", err)
	}
	if minRollup.Valid && (!minRaw.Valid || minRollup.Int64 < (minRaw.Int64/hourMs)*hourMs) {
		resp.ExpiredRawBucketsNotice = true
	}

	for k := range subSet {
		resp.AffectedSubscriptions = append(resp.AffectedSubscriptions, k)
	}
	for k := range hSet {
		resp.AffectedHarnesses = append(resp.AffectedHarnesses, k)
	}
	sort.Strings(resp.AffectedSubscriptions)
	sort.Strings(resp.AffectedHarnesses)
	return resp, nil
}

// ExecuteResumableReprice runs or resumes a crash-safe, snapshot-pinned repricing job (RC01–RC03):
//   - Requires a valid preview_digest for every new job (ErrPreviewRequired / ErrPreviewStale)
//   - Bounds execution strictly to id <= max_event_id persisted at job creation (excludes subsequent events)
//   - Pins applicable pricing schedules into pricing_snapshot_json and reuses that exact snapshot across restarts
//   - Rejects unknown job_id on resume with ErrRepriceJobNotFound (never starts an unintended new job)
//   - Revalidates protected billing periods INSIDE EVERY batch transaction (aborts on DB error)
//   - Persists min_affected_bucket atomically inside every batch transaction
//   - Marks job complete ONLY AFTER dimension-aware rollup verification succeeds without error
func (s *Server) ExecuteResumableReprice(ctx context.Context, req RepriceRequestDTO) (*RepriceJobDTO, error) {
	return s.executeResumableReprice(ctx, req)
}

func (s *Server) executeResumableReprice(ctx context.Context, req RepriceRequestDTO) (*RepriceJobDTO, error) {
	if err := validateRepriceRequestFields(req); err != nil {
		return nil, err
	}
	nowMs := s.nowMs()
	staleAfter := s.staleAfterMs()

	jobID := strings.TrimSpace(req.JobID)
	var job RepriceJobDTO
	job.OldTotals = map[string]int64{}
	job.NewTotals = map[string]int64{}
	var pinnedSchedules []engine.PricingSchedule

	if jobID != "" {
		// F03 / RC02: Resuming requires an existing persisted job_id and reuses its immutable pricing snapshot!
		var sMs, eMs, cMs, minBkt, rebuiltAt sql.NullInt64
		var allowEst int
		var oldJ, newJ, snapJSON string
		err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
			SELECT id, status, provider_filter, model_filter, start_ms, end_ms, allow_current_estimate, reason,
			       COALESCE(preview_digest,''), max_event_id, last_event_id, min_affected_bucket,
			       affected_events, updated_events, excluded_closed_events, old_totals_json, new_totals_json,
			       COALESCE(pricing_snapshot_json,''), created_at, rollups_rebuilt_at, completed_at, last_error
			FROM pricing_reprice_jobs WHERE id = ?
		`), jobID).Scan(&job.ID, &job.Status, &job.ProviderFilter, &job.ModelFilter, &sMs, &eMs, &allowEst, &job.Reason,
			&job.PreviewDigest, &job.MaxEventID, &job.LastEventID, &minBkt,
			&job.AffectedEvents, &job.UpdatedEvents, &job.ExcludedClosedEvents, &oldJ, &newJ,
			&snapJSON, &job.CreatedAtMs, &rebuiltAt, &cMs, &job.LastError)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, fmt.Errorf("%w: %s", ErrRepriceJobNotFound, jobID)
			}
			return nil, err
		}
		if sMs.Valid {
			v := sMs.Int64
			job.StartMs = &v
		}
		if eMs.Valid {
			v := eMs.Int64
			job.EndMs = &v
		}
		if minBkt.Valid {
			v := minBkt.Int64
			job.MinAffectedBucket = &v
		}
		if rebuiltAt.Valid {
			v := rebuiltAt.Int64
			job.RollupsRebuiltAtMs = &v
		}
		if cMs.Valid {
			v := cMs.Int64
			job.CompletedAtMs = &v
		}
		job.AllowCurrentEstimate = allowEst != 0
		_ = json.Unmarshal([]byte(oldJ), &job.OldTotals)
		_ = json.Unmarshal([]byte(newJ), &job.NewTotals)
		if job.Status == "complete" && job.RollupsRebuiltAtMs != nil {
			return &job, nil
		}
		if strings.TrimSpace(snapJSON) == "" {
			s.markRepriceJobFailed(ctx, job.ID, ErrRepriceSnapshotMissing.Error())
			return nil, ErrRepriceSnapshotMissing
		}
		if uErr := json.Unmarshal([]byte(snapJSON), &pinnedSchedules); uErr != nil {
			errMsg := fmt.Sprintf("decode pinned pricing snapshot: %v", uErr)
			s.markRepriceJobFailed(ctx, job.ID, errMsg)
			return nil, fmt.Errorf("%w: %v", ErrRepriceSnapshotMissing, uErr)
		}
		// Ensure resumed job is marked in_progress before continuing
		if _, uErr := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			UPDATE pricing_reprice_jobs SET status = 'in_progress', last_error = '' WHERE id = ?
		`), job.ID); uErr != nil {
			return nil, uErr
		}
		job.Status = "in_progress"
	} else {
		// RC01: Every new repricing job MUST provide a valid preview_digest matching the exact
		// bounded event population, applicable pricing schedule versions, and protected billing periods!
		if strings.TrimSpace(req.PreviewDigest) == "" {
			return nil, ErrPreviewRequired
		}
		allSchedules, sErr := s.loadPricingSchedulesErr(ctx)
		if sErr != nil {
			return nil, sErr
		}
		_, closedFP, cErr := s.loadClosedBillingIntervals(ctx, s.store.SQL)
		if cErr != nil {
			return nil, cErr
		}

		where := []string{"1=1"}
		args := []any{}
		if req.ProviderID != "" && req.ProviderID != "all" {
			where = append(where, "provider_id = ?")
			args = append(args, req.ProviderID)
		}
		if req.ModelID != "" && req.ModelID != "all" {
			where = append(where, "executed_model = ?")
			args = append(args, req.ModelID)
		}
		if req.StartMs != nil {
			where = append(where, "requested_at >= ?")
			args = append(args, *req.StartMs)
		}
		if req.EndMs != nil {
			where = append(where, "requested_at < ?")
			args = append(args, *req.EndMs)
		}
		if req.MaxEventID != nil {
			where = append(where, "id <= ?")
			args = append(args, *req.MaxEventID)
		}

		popRows, pErr := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
			SELECT id, provider_id, executed_model, requested_at, COALESCE(subscription_id,''),
			       pricing_status, COALESCE(api_equiv_currency,'USD'), api_equiv_micros
			FROM usage_events
			WHERE `+strings.Join(where, " AND ")+`
			ORDER BY id ASC
		`), args...)
		if pErr != nil {
			return nil, fmt.Errorf("snapshot reprice population: %w", pErr)
		}
		popHash := sha256.New()
		observedPairs := map[string]struct{}{}
		var actualMaxID, scannedCount int64
		for popRows.Next() {
			var (
				id, reqAt                 int64
				prov, mod, subID, st, cur string
				micros                    sql.NullInt64
			)
			if err := popRows.Scan(&id, &prov, &mod, &reqAt, &subID, &st, &cur, &micros); err != nil {
				_ = popRows.Close()
				return nil, fmt.Errorf("scan reprice population: %w", err)
			}
			scannedCount++
			if id > actualMaxID {
				actualMaxID = id
			}
			observedPairs[strings.ToLower(prov)+"\x00"+strings.ToLower(mod)] = struct{}{}
			hashPopulationEvent(popHash, id, reqAt, prov, mod, subID, st, cur, micros)
		}
		if err := popRows.Err(); err != nil {
			_ = popRows.Close()
			return nil, fmt.Errorf("iterate reprice population: %w", err)
		}
		_ = popRows.Close()

		if req.MaxEventID != nil && *req.MaxEventID != actualMaxID {
			return nil, fmt.Errorf("%w (max_event_id mismatch: requested=%d actual=%d)", ErrPreviewStale, *req.MaxEventID, actualMaxID)
		}

		pinnedSchedules = filterSchedulesForPopulation(allSchedules, observedPairs)
		popHex := hex.EncodeToString(popHash.Sum(nil))
		currentDigest := computeRepricePreviewDigest(req, actualMaxID, scannedCount, popHex, pinnedSchedules, closedFP)
		if strings.TrimSpace(req.PreviewDigest) != currentDigest {
			return nil, fmt.Errorf("%w (preview=%s current=%s)", ErrPreviewStale, req.PreviewDigest, currentDigest)
		}

		snapBytes, mErr := json.Marshal(pinnedSchedules)
		if mErr != nil {
			return nil, fmt.Errorf("marshal pricing snapshot: %w", mErr)
		}

		b := make([]byte, 6)
		_, _ = rand.Read(b)
		jobID = fmt.Sprintf("reprice-%d-%s", nowMs, hex.EncodeToString(b))
		reason := strings.TrimSpace(req.Reason)
		if reason == "" {
			if req.AllowCurrentEstimate {
				reason = "Operator confirmed historical estimate repricing"
			} else {
				reason = "Operator confirmed historical repricing"
			}
		}
		allowInt := 0
		if req.AllowCurrentEstimate {
			allowInt = 1
		}
		job = RepriceJobDTO{
			ID:                   jobID,
			Status:               "in_progress",
			ProviderFilter:       req.ProviderID,
			ModelFilter:          req.ModelID,
			StartMs:              req.StartMs,
			EndMs:                req.EndMs,
			AllowCurrentEstimate: req.AllowCurrentEstimate,
			Reason:               reason,
			PreviewDigest:        currentDigest,
			MaxEventID:           actualMaxID,
			OldTotals:            map[string]int64{},
			NewTotals:            map[string]int64{},
			CreatedAtMs:          nowMs,
		}
		if _, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO pricing_reprice_jobs(
				id, status, provider_filter, model_filter, start_ms, end_ms,
				allow_current_estimate, reason, preview_digest, max_event_id,
				pricing_snapshot_json, created_at
			)
			VALUES(?, 'in_progress', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`), job.ID, job.ProviderFilter, job.ModelFilter, job.StartMs, job.EndMs,
			allowInt, job.Reason, job.PreviewDigest, job.MaxEventID,
			string(snapBytes), job.CreatedAtMs); err != nil {
			return nil, err
		}
	}

	const chunkSize = 500
	batchesRun := 0
	for {
		if req.MaxBatches > 0 && batchesRun >= req.MaxBatches {
			// Deterministic partial execution hook (simulates crash/restart mid-job with persisted progress!)
			return &job, nil
		}

		// RC01: Strictly bound execution to id <= job.MaxEventID so events ingested after preview are excluded!
		where := []string{"id > ?", "id <= ?"}
		args := []any{job.LastEventID, job.MaxEventID}
		if job.ProviderFilter != "" && job.ProviderFilter != "all" {
			where = append(where, "provider_id = ?")
			args = append(args, job.ProviderFilter)
		}
		if job.ModelFilter != "" && job.ModelFilter != "all" {
			where = append(where, "executed_model = ?")
			args = append(args, job.ModelFilter)
		}
		if job.StartMs != nil {
			where = append(where, "requested_at >= ?")
			args = append(args, *job.StartMs)
		}
		if job.EndMs != nil {
			where = append(where, "requested_at < ?")
			args = append(args, *job.EndMs)
		}

		rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
			SELECT id, provider_id, executed_model, service_tier, requested_at, failed, token_quality,
			       COALESCE(subscription_id,''),
			       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			       output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
			       COALESCE(api_equiv_currency,'USD'), api_equiv_micros, pricing_status
			FROM usage_events
			WHERE `+strings.Join(where, " AND ")+`
			ORDER BY id ASC LIMIT `+strconv.Itoa(chunkSize)), args...)
		if err != nil {
			s.markRepriceJobFailed(ctx, job.ID, err.Error())
			return nil, err
		}

		type rowItem struct {
			id, reqAt            int64
			prov, mod, tier, sub string
			failed               bool
			b                    engine.CanonicalTokenBreakdown
			oldCur, oldStatus    string
			oldMicros            sql.NullInt64
		}
		var todo []rowItem
		for rows.Next() {
			var it rowItem
			var failedInt int
			var tokQ string
			if scanErr := rows.Scan(&it.id, &it.prov, &it.mod, &it.tier, &it.reqAt, &failedInt, &tokQ, &it.sub,
				&it.b.InputUncachedTokens, &it.b.CacheReadTokens, &it.b.CacheWrite5mTokens, &it.b.CacheWrite1hTokens,
				&it.b.OutputNonReasonTokens, &it.b.ReasoningTokens, &it.b.UnclassifiedTokens, &it.b.TotalTokens,
				&it.oldCur, &it.oldMicros, &it.oldStatus); scanErr != nil {
				_ = rows.Close()
				s.markRepriceJobFailed(ctx, job.ID, scanErr.Error())
				return nil, fmt.Errorf("scan reprice batch row: %w", scanErr)
			}
			it.failed = failedInt != 0
			it.b.Quality = engine.TokenQuality(tokQ)
			todo = append(todo, it)
		}
		if rErr := rows.Err(); rErr != nil {
			_ = rows.Close()
			s.markRepriceJobFailed(ctx, job.ID, rErr.Error())
			return nil, fmt.Errorf("iterate reprice batch rows: %w", rErr)
		}
		_ = rows.Close()
		if len(todo) == 0 {
			break
		}

		tx, err := s.store.SQL.BeginTx(ctx, nil)
		if err != nil {
			s.markRepriceJobFailed(ctx, job.ID, err.Error())
			return nil, err
		}

		// F03 / RC02: Revalidate protected billing periods INSIDE this batch transaction so any invoice confirmed
		// during a long-running or resumed reprice job is strictly protected!
		closedPeriods, _, cpErr := s.loadClosedBillingIntervals(ctx, tx)
		if cpErr != nil {
			_ = tx.Rollback()
			s.markRepriceJobFailed(ctx, job.ID, cpErr.Error())
			return nil, cpErr
		}

		updQ := s.store.Rebind(`
			UPDATE usage_events
			SET pricing_schedule_id = ?, pricing_schedule_version = ?, pricing_source = ?, pricing_match_reason = ?,
			    pricing_validated_at = ?, pricing_fresh_at_ingest = ?, pricing_status = ?,
			    api_equiv_currency = ?, api_equiv_micros = ?,
			    pricing_restated_at = ?, pricing_restatement_reason = ?
			WHERE id = ?
		`)
		for _, it := range todo {
			job.LastEventID = it.id
			if isInClosedBillingPeriod(closedPeriods, it.sub, it.reqAt) {
				job.ExcludedClosedEvents++
				continue
			}
			// RC02: Always price using the job's immutable pinned pricing snapshot!
			sched := matchScheduleAt(pinnedSchedules, it.prov, it.mod, it.tier, it.b.InputUncachedTokens+it.b.CacheReadTokens, it.reqAt, it.reqAt, staleAfter, job.AllowCurrentEstimate)
			priced := engine.PriceEvent(it.b, sched, it.failed)
			oldVal := int64(0)
			if it.oldMicros.Valid {
				oldVal = it.oldMicros.Int64
			}
			newVal := int64(0)
			if priced.Micros != nil {
				newVal = *priced.Micros
			}
			changed := it.oldStatus != string(priced.Status) || (it.oldMicros.Valid != (priced.Micros != nil)) || oldVal != newVal || it.oldCur != priced.Currency
			if !changed {
				continue
			}

			var schedID sql.NullString
			if priced.ScheduleID != nil {
				schedID = sql.NullString{String: *priced.ScheduleID, Valid: true}
			}
			var schedVer sql.NullInt64
			if priced.ScheduleVersion != nil {
				schedVer = sql.NullInt64{Int64: int64(*priced.ScheduleVersion), Valid: true}
			}
			var valAt sql.NullInt64
			if priced.ValidatedAt != nil {
				valAt = sql.NullInt64{Int64: *priced.ValidatedAt, Valid: true}
			}
			freshInt := 0
			if sched != nil && isScheduleFreshAt(sched, it.reqAt, staleAfter) {
				freshInt = 1
			}
			var micros sql.NullInt64
			if priced.Micros != nil {
				micros = sql.NullInt64{Int64: *priced.Micros, Valid: true}
			}
			reason := job.Reason
			if job.AllowCurrentEstimate && sched != nil && sched.EffectiveFrom > it.reqAt {
				reason = reason + " (historical estimate from current quote)"
			}
			if _, uErr := tx.ExecContext(ctx, updQ, schedID, schedVer, priced.PricingSource, priced.MatchReason,
				valAt, freshInt, string(priced.Status), priced.Currency, micros, nowMs, reason, it.id); uErr != nil {
				_ = tx.Rollback()
				s.markRepriceJobFailed(ctx, job.ID, uErr.Error())
				return nil, uErr
			}
			job.AffectedEvents++
			job.UpdatedEvents++
			if it.oldMicros.Valid {
				job.OldTotals[it.oldCur] += oldVal
			}
			if priced.Micros != nil {
				job.NewTotals[priced.Currency] += newVal
			}
			bkt := (it.reqAt / hourMs) * hourMs
			if job.MinAffectedBucket == nil || bkt < *job.MinAffectedBucket {
				v := bkt
				job.MinAffectedBucket = &v
			}
		}

		// F02: Persist min_affected_bucket transactionally alongside batch progress so crash/restart recovery
		// NEVER forgets earlier committed batches!
		oldJ, _ := json.Marshal(job.OldTotals)
		newJ, _ := json.Marshal(job.NewTotals)
		if _, pErr := tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE pricing_reprice_jobs
			SET last_event_id = ?, min_affected_bucket = ?, affected_events = ?, updated_events = ?,
			    excluded_closed_events = ?, old_totals_json = ?, new_totals_json = ?
			WHERE id = ?
		`), job.LastEventID, job.MinAffectedBucket, job.AffectedEvents, job.UpdatedEvents,
			job.ExcludedClosedEvents, string(oldJ), string(newJ), job.ID); pErr != nil {
			_ = tx.Rollback()
			s.markRepriceJobFailed(ctx, job.ID, pErr.Error())
			return nil, pErr
		}
		if cErr := tx.Commit(); cErr != nil {
			s.markRepriceJobFailed(ctx, job.ID, cErr.Error())
			return nil, cErr
		}
		batchesRun++
		if len(todo) < chunkSize {
			break
		}
	}

	// RC03: Rebuild ALL affected reconstructible hourly buckets from persisted job.MinAffectedBucket
	// and perform fail-closed, dimension-aware verification (request counts, tokens, and expenditure
	// per bucket, currency, and attribution dimension) BEFORE marking job complete!
	if job.MinAffectedBucket != nil {
		if rErr := s.rebuildAndVerifyRollupsFromBucket(ctx, *job.MinAffectedBucket); rErr != nil {
			s.markRepriceJobFailed(ctx, job.ID, rErr.Error())
			return nil, rErr
		}
	}

	comp := s.nowMs()
	job.RollupsRebuiltAtMs = &comp
	job.CompletedAtMs = &comp
	job.Status = "complete"
	if _, uErr := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		UPDATE pricing_reprice_jobs SET status = 'complete', rollups_rebuilt_at = ?, completed_at = ?, last_error = '' WHERE id = ?
	`), comp, comp, job.ID); uErr != nil {
		return nil, uErr
	}
	return &job, nil
}

func (s *Server) markRepriceJobFailed(ctx context.Context, id, errMsg string) {
	_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		UPDATE pricing_reprice_jobs SET status = 'failed', last_error = ? WHERE id = ?
	`), errMsg, id)
}

func (s *Server) handleListRepriceJobs(w http.ResponseWriter, r *http.Request) {
	rows, err := s.store.SQL.QueryContext(r.Context(), `
		SELECT id, status, provider_filter, model_filter, start_ms, end_ms, allow_current_estimate, reason,
		       COALESCE(preview_digest,''), max_event_id, last_event_id, min_affected_bucket,
		       affected_events, updated_events, excluded_closed_events, old_totals_json, new_totals_json,
		       created_at, rollups_rebuilt_at, completed_at, last_error
		FROM pricing_reprice_jobs ORDER BY created_at DESC LIMIT 25
	`)
	out := []RepriceJobDTO{}
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var job RepriceJobDTO
			var sMs, eMs, cMs, minBkt, rebuiltAt sql.NullInt64
			var allowEst int
			var oldJ, newJ string
			if rows.Scan(&job.ID, &job.Status, &job.ProviderFilter, &job.ModelFilter, &sMs, &eMs, &allowEst, &job.Reason,
				&job.PreviewDigest, &job.MaxEventID, &job.LastEventID, &minBkt,
				&job.AffectedEvents, &job.UpdatedEvents, &job.ExcludedClosedEvents, &oldJ, &newJ,
				&job.CreatedAtMs, &rebuiltAt, &cMs, &job.LastError) == nil {
				if sMs.Valid {
					v := sMs.Int64
					job.StartMs = &v
				}
				if eMs.Valid {
					v := eMs.Int64
					job.EndMs = &v
				}
				if minBkt.Valid {
					v := minBkt.Int64
					job.MinAffectedBucket = &v
				}
				if rebuiltAt.Valid {
					v := rebuiltAt.Int64
					job.RollupsRebuiltAtMs = &v
				}
				if cMs.Valid {
					v := cMs.Int64
					job.CompletedAtMs = &v
				}
				job.AllowCurrentEstimate = allowEst != 0
				job.OldTotals = map[string]int64{}
				job.NewTotals = map[string]int64{}
				_ = json.Unmarshal([]byte(oldJ), &job.OldTotals)
				_ = json.Unmarshal([]byte(newJ), &job.NewTotals)
				out = append(out, job)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"jobs": out})
}

func (s *Server) loadUnpricedObservedModels(ctx context.Context) []UnpricedObservedModelDTO {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT provider_id, executed_model, COUNT(*), COALESCE(SUM(total_tokens),0), MIN(requested_at), MAX(requested_at)
		FROM usage_events
		WHERE pricing_status IN ('unpriced_model', 'partial_unsupported')
		GROUP BY provider_id, executed_model
		ORDER BY COUNT(*) DESC
	`)
	out := []UnpricedObservedModelDTO{}
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var u UnpricedObservedModelDTO
		if rows.Scan(&u.ProviderID, &u.ModelID, &u.Requests, &u.TotalTokens, &u.FirstSeenAtMs, &u.LastSeenAtMs) == nil {
			out = append(out, u)
		}
	}
	return out
}
