package api

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
)

var supportedISOCurrencies = map[string]bool{
	"USD": true, "EUR": true, "GBP": true, "JPY": true, "CAD": true, "AUD": true,
	"BRL": true, "AOA": true, "CHF": true, "CNY": true, "INR": true, "SGD": true,
	"NZD": true, "SEK": true, "NOK": true, "DKK": true, "PLN": true, "MXN": true,
	"KRW": true, "HKD": true, "ZAR": true, "AED": true, "SAR": true, "TRY": true,
	"ILS": true, "CZK": true, "HUF": true, "RON": true, "CLP": true, "COP": true,
	"PEN": true, "ARS": true, "TWD": true, "THB": true, "MYR": true, "IDR": true,
	"PHP": true, "VND": true, "NGN": true, "KES": true, "MAD": true, "EGP": true,
	"UAH": true, "BGN": true,
}

func isValidCurrency(code string) bool {
	return supportedISOCurrencies[strings.ToUpper(strings.TrimSpace(code))]
}

type PortableRegistryBundle struct {
	SchemaVersion    int                  `json:"schema_version"`
	ExportedAt       string               `json:"exported_at,omitempty"`
	Scope            string               `json:"scope,omitempty"`
	ExcludedMetadata []string             `json:"excluded_metadata,omitempty"`
	Subscriptions    []SubscriptionDTO    `json:"subscriptions,omitempty"`
	PricingSchedules []PricingScheduleDTO `json:"pricing_schedules,omitempty"`
}

type PortableImportRequest struct {
	DryRun bool                   `json:"dry_run"`
	Bundle PortableRegistryBundle `json:"bundle"`
}

type PortableImportRecordError struct {
	Kind  string `json:"kind"` // bundle | subscription | pricing
	Index int    `json:"index"`
	ID    string `json:"id,omitempty"`
	Field string `json:"field,omitempty"`
	Error string `json:"error"`
}

type PortableImportResponse struct {
	OK                     bool                        `json:"ok"`
	DryRun                 bool                        `json:"dry_run"`
	Valid                  bool                        `json:"valid"`
	RolledBack             bool                        `json:"rolled_back"`
	SubscriptionsAdded     int                         `json:"subscriptions_added"`
	SubscriptionsUpdated   int                         `json:"subscriptions_updated"`
	SubscriptionsUnchanged int                         `json:"subscriptions_unchanged"`
	PricingAdded           int                         `json:"pricing_added"`
	PricingUnchanged       int                         `json:"pricing_unchanged"`
	Errors                 []PortableImportRecordError `json:"errors"`
	Warnings               []string                    `json:"warnings"`
}

const maxSafeIntMicros int64 = 9007199254740991 // JS Number.MAX_SAFE_INTEGER

func validateSubscriptionForImport(idx int, s *SubscriptionDTO) []PortableImportRecordError {
	var errs []PortableImportRecordError
	addErr := func(field, msg string) {
		errs = append(errs, PortableImportRecordError{
			Kind: "subscription", Index: idx, ID: strings.TrimSpace(s.ID), Field: field, Error: msg,
		})
	}
	s.ID = strings.TrimSpace(s.ID)
	s.Name = strings.TrimSpace(s.Name)
	s.ProviderID = strings.TrimSpace(s.ProviderID)
	s.Currency = strings.ToUpper(strings.TrimSpace(s.Currency))
	if s.Currency == "" {
		s.Currency = "USD"
	}
	if s.ID == "" {
		addErr("id", "id is required")
	}
	if s.Name == "" {
		addErr("name", "name is required")
	}
	if s.ProviderID == "" {
		addErr("provider_id", "provider_id is required")
	}
	if !isValidCurrency(s.Currency) {
		addErr("currency", fmt.Sprintf("unsupported currency code %q", s.Currency))
	}
	if s.MonthlyFeeMicros < 0 || s.MonthlyFeeMicros > maxSafeIntMicros {
		addErr("monthly_fee_micros", "monthly_fee_micros must be a non-negative safe integer")
	}
	if s.OverageMicros < 0 || s.OverageMicros > maxSafeIntMicros {
		addErr("overage_micros", "overage_micros must be a non-negative safe integer")
	}
	if s.BillingAnchorDay < 1 || s.BillingAnchorDay > 31 {
		addErr("billing_anchor_day", "billing_anchor_day must be between 1 and 31")
	}
	if s.BillingMode == "" {
		s.BillingMode = "fixed_recurring"
	}
	switch s.BillingMode {
	case "fixed_recurring", "payg_metered", "hybrid":
	default:
		addErr("billing_mode", fmt.Sprintf("invalid billing_mode %q", s.BillingMode))
	}
	if s.BillingFrequency == "" {
		s.BillingFrequency = "monthly"
	}
	switch s.BillingFrequency {
	case "monthly", "quarterly", "annual", "yearly", "custom":
	default:
		addErr("billing_frequency", fmt.Sprintf("invalid billing_frequency %q", s.BillingFrequency))
	}
	if s.AllocationMethod == "" {
		s.AllocationMethod = "api_equivalent"
	}
	switch s.AllocationMethod {
	case "api_equivalent", "tokens", "requests", "manual":
	default:
		addErr("allocation_method", fmt.Sprintf("invalid allocation_method %q", s.AllocationMethod))
	}
	if s.CostProvenance == "" {
		s.CostProvenance = "configured_recurring"
	}
	switch s.CostProvenance {
	case "confirmed_invoice", "configured_recurring", "metered_estimated":
	default:
		addErr("cost_provenance", fmt.Sprintf("invalid cost_provenance %q", s.CostProvenance))
	}
	if s.ActivatedAtMs < 0 {
		addErr("activated_at_ms", "activated_at_ms cannot be negative")
	}
	if s.CancelledAtMs != nil {
		if *s.CancelledAtMs <= 0 {
			addErr("cancelled_at_ms", "cancelled_at_ms must be positive")
		} else if s.ActivatedAtMs > 0 && *s.CancelledAtMs <= s.ActivatedAtMs {
			addErr("cancelled_at_ms", "cancelled_at_ms must be greater than activated_at_ms")
		}
	}
	return errs
}

func validatePricingScheduleFields(idx int, p *PricingScheduleDTO, requireEffectiveFrom bool) []PortableImportRecordError {
	var errs []PortableImportRecordError
	addErr := func(field, msg string) {
		errs = append(errs, PortableImportRecordError{
			Kind: "pricing", Index: idx, ID: strings.TrimSpace(p.ID), Field: field, Error: msg,
		})
	}
	p.ID = strings.TrimSpace(p.ID)
	p.ProviderID = strings.TrimSpace(p.ProviderID)
	p.ModelID = strings.TrimSpace(p.ModelID)
	p.Currency = strings.ToUpper(strings.TrimSpace(p.Currency))
	if p.Currency == "" {
		p.Currency = "USD"
	}
	if p.ID == "" {
		addErr("id", "id is required")
	}
	if p.ProviderID == "" {
		addErr("provider_id", "provider_id is required")
	}
	if p.ModelID == "" {
		addErr("model_id", "model_id is required")
	}
	if !isValidCurrency(p.Currency) {
		addErr("currency", fmt.Sprintf("unsupported currency code %q", p.Currency))
	}
	checkRate := func(field string, v int64) {
		if v < 0 || v > maxSafeIntMicros {
			addErr(field, fmt.Sprintf("%s must be a non-negative safe integer", field))
		}
	}
	checkRate("input_micros_per_1m", p.InputMicrosPer1M)
	checkRate("output_micros_per_1m", p.OutputMicrosPer1M)
	checkRate("cache_read_micros_per_1m", p.CacheReadMicrosPer1M)
	checkRate("cache_write_5m_micros_per_1m", p.CacheWrite5mMicrosPer1M)
	checkRate("cache_write_1h_micros_per_1m", p.CacheWrite1hMicrosPer1M)
	if p.ReasoningMicrosPer1M != nil {
		checkRate("reasoning_micros_per_1m", *p.ReasoningMicrosPer1M)
	}
	if p.ContextTierMinTokens < 0 || p.ContextTierMinTokens > maxSafeIntMicros {
		addErr("context_tier_min_tokens", "context_tier_min_tokens must be a non-negative integer")
	}
	if requireEffectiveFrom && p.EffectiveFromMs <= 0 {
		addErr("effective_from_ms", "effective_from_ms must be a positive timestamp")
	}
	if p.EffectiveFromMs < 0 {
		addErr("effective_from_ms", "effective_from_ms cannot be negative")
	}
	if p.EffectiveToMs != nil && p.EffectiveFromMs > 0 && *p.EffectiveToMs <= p.EffectiveFromMs {
		addErr("effective_to_ms", "effective_to_ms must be greater than effective_from_ms")
	}
	if p.ServiceTier == "" {
		p.ServiceTier = "standard"
	}
	switch p.ServiceTier {
	case "standard", "priority", "flex", "batch":
	default:
		addErr("service_tier", fmt.Sprintf("invalid service_tier %q", p.ServiceTier))
	}
	if p.PricingSource == "" {
		p.PricingSource = "custom_override"
	}
	if p.Status == "" {
		p.Status = "active"
	}
	switch p.Status {
	case "active", "superseded", "retired", "quarantined":
	default:
		addErr("status", fmt.Sprintf("invalid status %q", p.Status))
	}
	if p.ReasoningRateMode != "" {
		switch p.ReasoningRateMode {
		case "included_in_output", "separate", "unsupported":
		default:
			addErr("reasoning_rate_mode", fmt.Sprintf("invalid reasoning_rate_mode %q", p.ReasoningRateMode))
		}
	}
	return errs
}

func resolvePricingSemantics(dto PricingScheduleDTO) (crSup, cw5Sup, cw1Sup int, reasMode string, unsupJSON string) {
	unsupSet := map[string]bool{}
	for _, dim := range dto.UnsupportedDimensions {
		d := strings.ToLower(strings.TrimSpace(dim))
		if d != "" {
			unsupSet[d] = true
		}
	}
	// Preserve explicit support flags faithfully! Never silently turn unsupported cache dimensions into free ($0) support!
	crSup = 1
	if dto.CacheReadSupported != nil {
		if !*dto.CacheReadSupported {
			crSup = 0
		}
	} else if unsupSet["cache_read"] {
		crSup = 0
	}
	cw5Sup = 1
	if dto.CacheWrite5mSupported != nil {
		if !*dto.CacheWrite5mSupported {
			cw5Sup = 0
		}
	} else if unsupSet["cache_write_5m"] {
		cw5Sup = 0
	}
	cw1Sup = 1
	if dto.CacheWrite1hSupported != nil {
		if !*dto.CacheWrite1hSupported {
			cw1Sup = 0
		}
	} else if unsupSet["cache_write_1h"] {
		cw1Sup = 0
	}

	if crSup == 0 {
		unsupSet["cache_read"] = true
	}
	if cw5Sup == 0 {
		unsupSet["cache_write_5m"] = true
	}
	if cw1Sup == 0 {
		unsupSet["cache_write_1h"] = true
	}

	reasMode = strings.TrimSpace(dto.ReasoningRateMode)
	if reasMode == "" {
		if unsupSet["reasoning"] {
			reasMode = "unsupported"
		} else if dto.ReasoningMicrosPer1M != nil {
			reasMode = "separate"
		} else {
			reasMode = "included_in_output"
		}
	}
	if reasMode == "unsupported" {
		unsupSet["reasoning"] = true
	}

	dims := make([]string, 0, len(unsupSet))
	for d := range unsupSet {
		dims = append(dims, d)
	}
	sort.Strings(dims)
	raw, _ := json.Marshal(dims)
	unsupJSON = string(raw)
	return crSup, cw5Sup, cw1Sup, reasMode, unsupJSON
}

// handlePortableImport performs transactional, idempotent dry-run preview or atomic
// import of versioned Subscriptions and Pricing Schedules while preserving all
// pricing semantics, unsupported cache flags, provenance, and historical validity.
func (s *Server) handlePortableImport(w http.ResponseWriter, r *http.Request) {
	var req PortableImportRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}

	resp := PortableImportResponse{
		DryRun:   req.DryRun,
		Errors:   []PortableImportRecordError{},
		Warnings: []string{},
	}

	if req.Bundle.SchemaVersion != 1 {
		resp.Errors = append(resp.Errors, PortableImportRecordError{
			Kind:  "bundle",
			Index: -1,
			Field: "schema_version",
			Error: fmt.Sprintf("unsupported schema_version %d (expected 1)", req.Bundle.SchemaVersion),
		})
	}
	if len(req.Bundle.Subscriptions) == 0 && len(req.Bundle.PricingSchedules) == 0 {
		resp.Errors = append(resp.Errors, PortableImportRecordError{
			Kind:  "bundle",
			Index: -1,
			Error: "bundle must include at least one subscription or pricing_schedule",
		})
	}

	seenSubIDs := map[string]bool{}
	for i := range req.Bundle.Subscriptions {
		sub := &req.Bundle.Subscriptions[i]
		resp.Errors = append(resp.Errors, validateSubscriptionForImport(i, sub)...)
		if sub.ID != "" {
			if seenSubIDs[sub.ID] {
				resp.Errors = append(resp.Errors, PortableImportRecordError{
					Kind: "subscription", Index: i, ID: sub.ID, Field: "id", Error: "duplicate subscription id in bundle",
				})
			}
			seenSubIDs[sub.ID] = true
		}
	}

	seenPriceIDs := map[string]bool{}
	for i := range req.Bundle.PricingSchedules {
		p := &req.Bundle.PricingSchedules[i]
		resp.Errors = append(resp.Errors, validatePricingScheduleFields(i, p, true)...)
		if p.ID != "" {
			if seenPriceIDs[p.ID] {
				resp.Errors = append(resp.Errors, PortableImportRecordError{
					Kind: "pricing", Index: i, ID: p.ID, Field: "id", Error: "duplicate pricing schedule id in bundle",
				})
			}
			seenPriceIDs[p.ID] = true
		}
	}

	ctx := r.Context()
	tx, txErr := s.store.SQL.BeginTx(ctx, nil)
	if txErr != nil {
		internalError(w, "begin portable import tx", txErr)
		return
	}
	defer func() { _ = tx.Rollback() }()

	now := s.nowMs()

	// Check existing rows & idempotency conflicts inside the transaction!
	for i := range req.Bundle.Subscriptions {
		sub := req.Bundle.Subscriptions[i]
		if sub.ID == "" {
			continue
		}
		var exists int
		_ = tx.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM subscriptions WHERE id = ?`), sub.ID).Scan(&exists)
		if exists > 0 {
			resp.SubscriptionsUpdated++
		} else {
			resp.SubscriptionsAdded++
		}
	}

	type resolvedPriceRow struct {
		dto            PricingScheduleDTO
		alreadyExact   bool
		crSup          int
		cw5Sup         int
		cw1Sup         int
		reasMode       string
		unsupJSON      string
		sourceProvider string
		sourceModel    string
		matchReason    string
		unit           string
		version        int
		isLegacy       int
	}
	resolvedPrices := make([]resolvedPriceRow, 0, len(req.Bundle.PricingSchedules))

	for i, dto := range req.Bundle.PricingSchedules {
		if dto.ID == "" {
			continue
		}
		crSup, cw5Sup, cw1Sup, reasMode, unsupJSON := resolvePricingSemantics(dto)
		srcProv := strings.TrimSpace(dto.SourceProviderID)
		if srcProv == "" {
			srcProv = dto.ProviderID
		}
		srcModel := strings.TrimSpace(dto.SourceModelID)
		if srcModel == "" {
			srcModel = dto.ModelID
		}
		// Distinguish imported catalogue data from freshly synchronised live feeds while preserving original provenance!
		matchReason := strings.TrimSpace(dto.MatchReason)
		if matchReason == "" {
			matchReason = "portable_import"
		}
		unit := strings.TrimSpace(dto.Unit)
		if unit == "" {
			unit = "usd_per_1m_tokens"
		}
		ver := dto.Version
		if ver <= 0 {
			ver = 1
		}
		isLeg := 0
		if dto.IsLegacyBaseline {
			isLeg = 1
		}

		var exProv, exModel, exCur, exTier, exSource, exReasMode, exUnsup, exStatus string
		var exCtx, exIn, exOut, exCR, exCW5, exCW1, exEffFrom int64
		var exReas, exEffTo sql.NullInt64
		var exCRSup, exCW5Sup, exCW1Sup int
		err := tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT provider_id, model_id, service_tier, context_tier_min_tokens, currency,
			       input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
			       cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
			       effective_from, effective_to, pricing_source,
			       COALESCE(cache_read_supported, 0), COALESCE(cache_write_5m_supported, 1), COALESCE(cache_write_1h_supported, 1),
			       COALESCE(reasoning_rate_mode, 'included_in_output'), COALESCE(unsupported_dimensions_json, '[]'),
			       COALESCE(status, 'active')
			FROM pricing_schedules WHERE id = ?
		`), dto.ID).Scan(
			&exProv, &exModel, &exTier, &exCtx, &exCur,
			&exIn, &exOut, &exCR, &exCW5, &exCW1, &exReas,
			&exEffFrom, &exEffTo, &exSource,
			&exCRSup, &exCW5Sup, &exCW1Sup,
			&exReasMode, &exUnsup, &exStatus,
		)
		if err == nil {
			// Existing immutable pricing row with same ID -> verify exact semantic match for idempotency!
			reasMatch := (dto.ReasoningMicrosPer1M == nil && !exReas.Valid) ||
				(dto.ReasoningMicrosPer1M != nil && exReas.Valid && *dto.ReasoningMicrosPer1M == exReas.Int64)
			effToMatch := (dto.EffectiveToMs == nil && !exEffTo.Valid) ||
				(dto.EffectiveToMs != nil && exEffTo.Valid && *dto.EffectiveToMs == exEffTo.Int64)
			if exProv == dto.ProviderID && exModel == dto.ModelID && exTier == dto.ServiceTier &&
				exCtx == dto.ContextTierMinTokens && exCur == dto.Currency &&
				exIn == dto.InputMicrosPer1M && exOut == dto.OutputMicrosPer1M &&
				exCR == dto.CacheReadMicrosPer1M && exCW5 == dto.CacheWrite5mMicrosPer1M &&
				exCW1 == dto.CacheWrite1hMicrosPer1M && reasMatch &&
				exEffFrom == dto.EffectiveFromMs && effToMatch &&
				exSource == dto.PricingSource &&
				exCRSup == crSup && exCW5Sup == cw5Sup && exCW1Sup == cw1Sup &&
				exReasMode == reasMode && exUnsup == unsupJSON {
				resp.PricingUnchanged++
				resolvedPrices = append(resolvedPrices, resolvedPriceRow{dto: dto, alreadyExact: true})
				continue
			}
			resp.Errors = append(resp.Errors, PortableImportRecordError{
				Kind:  "pricing",
				Index: i,
				ID:    dto.ID,
				Field: "id",
				Error: "pricing schedule id already exists with different financial terms (immutable versions cannot be overwritten in place)",
			})
			continue
		} else if err != sql.ErrNoRows {
			internalError(w, "lookup pricing schedule during import", err)
			return
		}

		resp.PricingAdded++
		resolvedPrices = append(resolvedPrices, resolvedPriceRow{
			dto:            dto,
			alreadyExact:   false,
			crSup:          crSup,
			cw5Sup:         cw5Sup,
			cw1Sup:         cw1Sup,
			reasMode:       reasMode,
			unsupJSON:      unsupJSON,
			sourceProvider: srcProv,
			sourceModel:    srcModel,
			matchReason:    matchReason,
			unit:           unit,
			version:        ver,
			isLegacy:       isLeg,
		})
	}

	if len(resp.Errors) > 0 {
		resp.Valid = false
		resp.OK = false
		resp.RolledBack = !req.DryRun
		status := http.StatusOK
		if !req.DryRun {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, resp)
		return
	}

	resp.Valid = true
	if resp.SubscriptionsUpdated > 0 || resp.PricingUnchanged > 0 {
		resp.Warnings = append(resp.Warnings, fmt.Sprintf(
			"Idempotent re-import: %d existing subscription(s) updated in place, %d identical pricing schedule(s) unchanged.",
			resp.SubscriptionsUpdated, resp.PricingUnchanged,
		))
	}

	if req.DryRun {
		resp.OK = true
		writeJSON(w, http.StatusOK, resp)
		return
	}

	// Execute ALL writes inside the single SQL transaction (atomic rollback on any error!)
	for _, dto := range req.Bundle.Subscriptions {
		activatedAt := dto.ActivatedAtMs
		if activatedAt == 0 {
			var existingActivated int64
			if err := tx.QueryRowContext(ctx, s.store.Rebind(`SELECT activated_at FROM subscriptions WHERE id = ?`), dto.ID).Scan(&existingActivated); err == nil && existingActivated > 0 {
				activatedAt = existingActivated
			} else {
				activatedAt = now
			}
		}
		s.ensureProvider(ctx, tx, dto.ProviderID, now)
		labelsJSON, _ := json.Marshal(dto.Labels)
		if _, err := tx.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO subscriptions(id, name, provider_id, plan_name, billing_mode, currency, recurring_micros, overage_micros, billing_frequency, billing_anchor_day, activated_at, cancelled_at, archived_at, allocation_method, labels_json, cost_provenance, updated_at)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				name=excluded.name, provider_id=excluded.provider_id, plan_name=excluded.plan_name,
				billing_mode=excluded.billing_mode, currency=excluded.currency, recurring_micros=excluded.recurring_micros,
				overage_micros=excluded.overage_micros, billing_frequency=excluded.billing_frequency,
				billing_anchor_day=excluded.billing_anchor_day, activated_at=excluded.activated_at,
				cancelled_at=excluded.cancelled_at, archived_at=excluded.archived_at,
				allocation_method=excluded.allocation_method, labels_json=excluded.labels_json,
				cost_provenance=excluded.cost_provenance, updated_at=excluded.updated_at
		`), dto.ID, dto.Name, dto.ProviderID, dto.PlanName, dto.BillingMode, dto.Currency,
			dto.MonthlyFeeMicros, dto.OverageMicros, dto.BillingFrequency, dto.BillingAnchorDay,
			activatedAt, dto.CancelledAtMs, dto.ArchivedAtMs, dto.AllocationMethod,
			string(labelsJSON), dto.CostProvenance, now); err != nil {
			resp.OK = false
			resp.RolledBack = true
			resp.Errors = append(resp.Errors, PortableImportRecordError{
				Kind: "subscription", ID: dto.ID, Error: err.Error(),
			})
			writeJSON(w, http.StatusInternalServerError, resp)
			return
		}
	}

	for _, rp := range resolvedPrices {
		if rp.alreadyExact {
			continue
		}
		dto := rp.dto
		s.ensureProvider(ctx, tx, dto.ProviderID, now)
		// Preserve exact original observed_at / validated_at (NEVER fabricate fresh sync timestamps!)
		var obsAt, valAt any
		if dto.ObservedAtMs != nil {
			obsAt = *dto.ObservedAtMs
		}
		if dto.ValidatedAtMs != nil {
			valAt = *dto.ValidatedAtMs
		}
		if _, err := tx.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO pricing_schedules(
				id, provider_id, model_id, source_provider_id, source_model_id, match_reason, unit,
				service_tier, context_tier_min_tokens, currency,
				input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
				cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
				effective_from, effective_to, pricing_source, version, observed_at, validated_at,
				is_legacy_baseline, cache_read_supported, cache_write_5m_supported, cache_write_1h_supported, reasoning_rate_mode,
				unsupported_dimensions_json, status, notes
			)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`), dto.ID, dto.ProviderID, dto.ModelID, rp.sourceProvider, rp.sourceModel, rp.matchReason, rp.unit,
			dto.ServiceTier, dto.ContextTierMinTokens, dto.Currency,
			dto.InputMicrosPer1M, dto.OutputMicrosPer1M, dto.CacheReadMicrosPer1M,
			dto.CacheWrite5mMicrosPer1M, dto.CacheWrite1hMicrosPer1M, dto.ReasoningMicrosPer1M,
			dto.EffectiveFromMs, dto.EffectiveToMs, dto.PricingSource, rp.version, obsAt, valAt,
			rp.isLegacy, rp.crSup, rp.cw5Sup, rp.cw1Sup, rp.reasMode,
			rp.unsupJSON, dto.Status, dto.Notes); err != nil {
			resp.OK = false
			resp.RolledBack = true
			resp.Errors = append(resp.Errors, PortableImportRecordError{
				Kind: "pricing", ID: dto.ID, Error: err.Error(),
			})
			writeJSON(w, http.StatusInternalServerError, resp)
			return
		}
	}

	if err := tx.Commit(); err != nil {
		internalError(w, "commit portable import tx", err)
		return
	}

	resp.OK = true
	writeJSON(w, http.StatusOK, resp)
}
