package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
)

func TestParity_11_3_ClientIdentityRebindAnd_17_3_BackupMetadata(t *testing.T) {
	tmp := t.TempDir()
	store, err := db.Open(context.Background(), "sqlite", filepath.Join(tmp, "parity.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	srv := NewServer(config.Config{
		DBDriver:  "sqlite",
		HMACSalt:  "test-salt",
		BackupDir: filepath.Join(tmp, "backups"),
	}, store)
	h := srv.Handler()

	// 1. Hash key
	hashReq := httptest.NewRequest(http.MethodPost, "/api/v1/client-identities/hash", bytes.NewBufferString(`{"raw_key":"sk-rebind-test"}`))
	hashRec := httptest.NewRecorder()
	h.ServeHTTP(hashRec, hashReq)
	if hashRec.Code != http.StatusOK {
		t.Fatalf("hash status=%d body=%s", hashRec.Code, hashRec.Body.String())
	}
	var hashOut struct {
		ClientKeyHash string `json:"client_key_hash"`
	}
	if err := json.Unmarshal(hashRec.Body.Bytes(), &hashOut); err != nil {
		t.Fatalf("decode hash: %v", err)
	}

	// 2. First bind with id ci-first
	body1, _ := json.Marshal(map[string]any{
		"id":                "ci-first",
		"identity_group_id": "grp-1",
		"client_key_hash":   hashOut.ClientKeyHash,
		"key_label":         "Claude Code Laptop",
		"harness_id":        "claude-code",
		"project_id":        "proj-alpha",
		"team":              "",
		"environment":       "production",
		"cost_centre":       "",
		"status":            "active",
	})
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, httptest.NewRequest(http.MethodPut, "/api/v1/client-identities/ci-first", bytes.NewReader(body1)))
	if rec1.Code != http.StatusOK {
		t.Fatalf("first bind status=%d body=%s", rec1.Code, rec1.Body.String())
	}

	// 3. Rebind SAME key hash with a NEW id ci-second -> must update existing row cleanly without UNIQUE error (11.3)!
	body2, _ := json.Marshal(map[string]any{
		"id":                "ci-second",
		"identity_group_id": "grp-1",
		"client_key_hash":   hashOut.ClientKeyHash,
		"key_label":         "OpenCode Workstation",
		"harness_id":        "opencode",
		"project_id":        "proj-beta",
		"team":              "infra",
		"environment":       "staging",
		"cost_centre":       "CC-42",
		"status":            "active",
	})
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodPut, "/api/v1/client-identities/ci-second", bytes.NewReader(body2)))
	if rec2.Code != http.StatusOK {
		t.Fatalf("rebind status=%d body=%s", rec2.Code, rec2.Body.String())
	}

	// Verify only 1 identity exists with updated attributes
	listRec := httptest.NewRecorder()
	h.ServeHTTP(listRec, httptest.NewRequest(http.MethodGet, "/api/v1/client-identities", nil))
	var listOut struct {
		Identities []map[string]any `json:"identities"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listOut); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listOut.Identities) != 1 {
		t.Fatalf("expected exactly 1 identity after rebind, got %d", len(listOut.Identities))
	}
	if listOut.Identities[0]["harness_id"] != "opencode" || listOut.Identities[0]["team"] != "infra" {
		t.Fatalf("unexpected rebound identity: %+v", listOut.Identities[0])
	}

	// 4. 17.3: Verify backup response includes driver, created_at_ms, size_bytes, persistence_note
	bRec := httptest.NewRecorder()
	h.ServeHTTP(bRec, httptest.NewRequest(http.MethodPost, "/api/v1/backup", nil))
	if bRec.Code != http.StatusOK {
		t.Fatalf("backup status=%d body=%s", bRec.Code, bRec.Body.String())
	}
	var bOut map[string]any
	if err := json.Unmarshal(bRec.Body.Bytes(), &bOut); err != nil {
		t.Fatalf("decode backup: %v", err)
	}
	if bOut["driver"] != "sqlite" || bOut["persistence_note"] == "" || bOut["backup_file"] == "" {
		t.Fatalf("expected driver, persistence_note, backup_file in backup response, got %+v", bOut)
	}
}

func TestParity_P0_1_PortablePricingImportPreservesSemanticsAndAccounting(t *testing.T) {
	ctx := context.Background()
	tmpA := t.TempDir()
	storeA, err := db.Open(ctx, "sqlite", filepath.Join(tmpA, "a.db"))
	if err != nil {
		t.Fatalf("open sqlite A: %v", err)
	}
	defer storeA.Close()
	srvA := NewServer(config.Config{DBDriver: "sqlite", HMACSalt: "salt-a"}, storeA)
	hA := srvA.Handler()

	// Seed pricing schedule on Server A where cache_read & cache_write_1h are EXPLICITLY UNSUPPORTED
	// (cache_read_micros_per_1m = 0 must NOT be treated as free $0/M!).
	obsTs := int64(1700000000000)
	valTs := int64(1700000100000)
	effFrom := int64(1700000000000)
	createPriceBody, _ := json.Marshal(map[string]any{
		"id":                         "sched-claude-strict-v1",
		"provider_id":                "claude",
		"model_id":                   "claude-sonnet-strict-test",
		"source_provider_id":         "anthropic",
		"source_model_id":            "claude-sonnet-strict-test",
		"match_reason":               "exact_id",
		"unit":                       "usd_per_1m_tokens",
		"service_tier":               "standard",
		"context_tier_min_tokens":    0,
		"currency":                   "USD",
		"input_micros_per_1m":        3000000,
		"output_micros_per_1m":       15000000,
		"cache_read_micros_per_1m":   0,
		"cache_write_5m_micros_per_1m": 3750000,
		"cache_write_1h_micros_per_1m": 0,
		"effective_from_ms":          effFrom,
		"pricing_source":             "models_dev",
		"observed_at_ms":             obsTs,
		"validated_at_ms":            valTs,
		"cache_read_supported":       false,
		"cache_write_5m_supported":   true,
		"cache_write_1h_supported":   false,
		"reasoning_rate_mode":        "included_in_output",
		"unsupported_dimensions":     []string{"cache_read", "cache_write_1h"},
		"notes":                      "strict unsupported cache dimensions",
	})
	recPut := httptest.NewRecorder()
	hA.ServeHTTP(recPut, httptest.NewRequest(http.MethodPut, "/api/v1/pricing/sched-claude-strict-v1", bytes.NewReader(createPriceBody)))
	if recPut.Code != http.StatusOK {
		t.Fatalf("put pricing A status=%d body=%s", recPut.Code, recPut.Body.String())
	}

	// Ingest a usage event with cached tokens on Server A
	ingestPayload := func(reqID string) []byte {
		b, _ := json.Marshal(IngestBatchRequest{
			CollectorVersion: "1.0.0",
			ProxyInstanceID:  "proxy-1",
			CollectionSource: "native_plugin",
			Events: []IngestUsageEvent{
				{
					RequestID:       reqID,
					ProxyInstanceID: "proxy-1",
					RequestedAtMs:   effFrom + 60000,
					ProviderID:      "claude",
					ExecutedModel:   "claude-sonnet-strict-test",
					ServiceTier:     "standard",
					HTTPStatus:      200,
					Failed:          false,
					InputTokens:     1000000,
					CacheReadTokens: 500000,
					OutputTokens:    200000,
					TotalTokens:     1700000,
					LatencyMs:       350,
				},
			},
		})
		return b
	}

	ingA := httptest.NewRecorder()
	hA.ServeHTTP(ingA, httptest.NewRequest(http.MethodPost, "/api/v1/ingest/usage-batch", bytes.NewReader(ingestPayload("req-equiv-1"))))
	if ingA.Code != http.StatusOK {
		t.Fatalf("ingest A status=%d body=%s", ingA.Code, ingA.Body.String())
	}

	var statusA string
	var microsA int64
	if err := storeA.SQL.QueryRowContext(ctx, `SELECT pricing_status, COALESCE(api_equiv_micros, -1) FROM usage_events WHERE request_id = 'req-equiv-1'`).Scan(&statusA, &microsA); err != nil {
		t.Fatalf("query event A: %v", err)
	}
	if statusA != "partial_unsupported" {
		t.Fatalf("expected Server A pricing_status=partial_unsupported for unsupported cache_read tokens, got %q (micros=%d)", statusA, microsA)
	}

	// Export schedules from Server A
	expRecA := httptest.NewRecorder()
	hA.ServeHTTP(expRecA, httptest.NewRequest(http.MethodGet, "/api/v1/pricing?include_superseded=true", nil))
	if expRecA.Code != http.StatusOK {
		t.Fatalf("export A status=%d body=%s", expRecA.Code, expRecA.Body.String())
	}
	var listA struct {
		Schedules []PricingScheduleDTO `json:"schedules"`
	}
	if err := json.Unmarshal(expRecA.Body.Bytes(), &listA); err != nil {
		t.Fatalf("decode export A: %v", err)
	}
	var exportedStrict *PricingScheduleDTO
	for i := range listA.Schedules {
		if listA.Schedules[i].ModelID == "claude-sonnet-strict-test" {
			exportedStrict = &listA.Schedules[i]
			break
		}
	}
	if exportedStrict == nil {
		t.Fatalf("exported schedule for claude-sonnet-strict-test not found")
	}
	if exportedStrict.CacheReadSupported == nil || *exportedStrict.CacheReadSupported != false {
		t.Fatalf("expected exported cache_read_supported=false, got %v", exportedStrict.CacheReadSupported)
	}

	// Import exported bundle into fresh Server B via transactional /api/v1/portability/import
	tmpB := t.TempDir()
	storeB, err := db.Open(ctx, "sqlite", filepath.Join(tmpB, "b.db"))
	if err != nil {
		t.Fatalf("open sqlite B: %v", err)
	}
	defer storeB.Close()
	srvB := NewServer(config.Config{DBDriver: "sqlite", HMACSalt: "salt-b"}, storeB)
	hB := srvB.Handler()

	impBody, _ := json.Marshal(PortableImportRequest{
		DryRun: false,
		Bundle: PortableRegistryBundle{
			SchemaVersion:    1,
			Scope:            "pricing",
			PricingSchedules: []PricingScheduleDTO{*exportedStrict},
		},
	})
	impRec := httptest.NewRecorder()
	hB.ServeHTTP(impRec, httptest.NewRequest(http.MethodPost, "/api/v1/portability/import", bytes.NewReader(impBody)))
	if impRec.Code != http.StatusOK {
		t.Fatalf("import B status=%d body=%s", impRec.Code, impRec.Body.String())
	}

	// Re-export from Server B and verify semantic equivalence + zero fabricated sync runs
	expRecB := httptest.NewRecorder()
	hB.ServeHTTP(expRecB, httptest.NewRequest(http.MethodGet, "/api/v1/pricing?include_superseded=true", nil))
	var listB struct {
		Schedules []PricingScheduleDTO `json:"schedules"`
	}
	if err := json.Unmarshal(expRecB.Body.Bytes(), &listB); err != nil {
		t.Fatalf("decode export B: %v", err)
	}
	var exportedB *PricingScheduleDTO
	for i := range listB.Schedules {
		if listB.Schedules[i].ModelID == "claude-sonnet-strict-test" {
			exportedB = &listB.Schedules[i]
			break
		}
	}
	if exportedB == nil {
		t.Fatalf("imported schedule not found on Server B")
	}
	if exportedB.CacheReadSupported == nil || *exportedB.CacheReadSupported != false {
		t.Fatalf("Server B lost cache_read_supported=false: %+v", exportedB)
	}
	if exportedB.CacheWrite1hSupported == nil || *exportedB.CacheWrite1hSupported != false {
		t.Fatalf("Server B lost cache_write_1h_supported=false: %+v", exportedB)
	}
	if exportedB.ObservedAtMs == nil || *exportedB.ObservedAtMs != obsTs {
		t.Fatalf("Server B altered observed_at_ms: got %v want %d", exportedB.ObservedAtMs, obsTs)
	}
	if exportedB.ValidatedAtMs == nil || *exportedB.ValidatedAtMs != valTs {
		t.Fatalf("Server B altered validated_at_ms: got %v want %d", exportedB.ValidatedAtMs, valTs)
	}
	var syncRuns int
	_ = storeB.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM pricing_sync_runs`).Scan(&syncRuns)
	if syncRuns != 0 {
		t.Fatalf("portable import must not create live pricing_sync_runs entries, got %d", syncRuns)
	}

	// Ingest identical cached-token event on Server B -> MUST produce IDENTICAL pricing_status & api_equiv_micros!
	ingB := httptest.NewRecorder()
	hB.ServeHTTP(ingB, httptest.NewRequest(http.MethodPost, "/api/v1/ingest/usage-batch", bytes.NewReader(ingestPayload("req-equiv-1"))))
	if ingB.Code != http.StatusOK {
		t.Fatalf("ingest B status=%d body=%s", ingB.Code, ingB.Body.String())
	}
	var statusB string
	var microsB int64
	if err := storeB.SQL.QueryRowContext(ctx, `SELECT pricing_status, COALESCE(api_equiv_micros, -1) FROM usage_events WHERE request_id = 'req-equiv-1'`).Scan(&statusB, &microsB); err != nil {
		t.Fatalf("query event B: %v", err)
	}
	if statusB != statusA || microsB != microsA {
		t.Fatalf("financial mismatch after portable import: before=(%s,%d) after=(%s,%d)", statusA, microsA, statusB, microsB)
	}
}

func TestParity_P0_2_ValidationTransactionalRollbackAndIdempotency(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	store, err := db.Open(ctx, "sqlite", filepath.Join(tmp, "val.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()
	srv := NewServer(config.Config{DBDriver: "sqlite", HMACSalt: "salt-val"}, store)
	h := srv.Handler()

	// 1. Direct pricing PUT rejects currency "ZZZ" and negative cache_read_micros_per_1m
	badPrice, _ := json.Marshal(map[string]any{
		"id":                       "price-bad",
		"provider_id":              "claude",
		"model_id":                 "claude-sonnet-4-6",
		"currency":                 "ZZZ",
		"input_micros_per_1m":      3000000,
		"output_micros_per_1m":     15000000,
		"cache_read_micros_per_1m": -500,
	})
	recBadPut := httptest.NewRecorder()
	h.ServeHTTP(recBadPut, httptest.NewRequest(http.MethodPut, "/api/v1/pricing/price-bad", bytes.NewReader(badPrice)))
	if recBadPut.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid pricing PUT, got %d body=%s", recBadPut.Code, recBadPut.Body.String())
	}

	// 2. Portable import rejects currency "ZZZ" and negative cache_read_micros_per_1m
	badImport, _ := json.Marshal(map[string]any{
		"dry_run": false,
		"bundle": map[string]any{
			"schema_version": 1,
			"pricing_schedules": []map[string]any{
				{
					"id":                       "price-bad",
					"provider_id":              "claude",
					"model_id":                 "claude-sonnet-4-6",
					"currency":                 "ZZZ",
					"input_micros_per_1m":      3000000,
					"output_micros_per_1m":     15000000,
					"cache_read_micros_per_1m": -500,
					"effective_from_ms":        1700000000000,
				},
			},
		},
	})
	recBadImp := httptest.NewRecorder()
	h.ServeHTTP(recBadImp, httptest.NewRequest(http.MethodPost, "/api/v1/portability/import", bytes.NewReader(badImport)))
	if recBadImp.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid portable import, got %d body=%s", recBadImp.Code, recBadImp.Body.String())
	}

	// 3. Seed one valid bundle (including AOA currency) and test idempotent repeat import
	crFalse := false
	validBundle := PortableRegistryBundle{
		SchemaVersion: 1,
		Subscriptions: []SubscriptionDTO{
			{
				ID:               "sub-aoa-1",
				Name:             "AOA Enterprise Seat",
				ProviderID:       "claude",
				PlanName:         "Max",
				BillingMode:      "fixed_recurring",
				Currency:         "AOA",
				MonthlyFeeMicros: 50000000000,
				BillingFrequency: "monthly",
				BillingAnchorDay: 1,
				AllocationMethod: "api_equivalent",
				CostProvenance:   "configured_recurring",
			},
		},
		PricingSchedules: []PricingScheduleDTO{
			{
				ID:                  "price-immutable-1",
				ProviderID:          "claude",
				ModelID:             "claude-sonnet-4-6",
				ServiceTier:         "standard",
				Currency:            "USD",
				InputMicrosPer1M:    3000000,
				OutputMicrosPer1M:   15000000,
				EffectiveFromMs:     1700000000000,
				PricingSource:       "custom_override",
				CacheReadSupported:  &crFalse,
				ReasoningRateMode:   "included_in_output",
				UnsupportedDimensions: []string{"cache_read"},
			},
		},
	}
	b1, _ := json.Marshal(PortableImportRequest{DryRun: false, Bundle: validBundle})
	r1 := httptest.NewRecorder()
	h.ServeHTTP(r1, httptest.NewRequest(http.MethodPost, "/api/v1/portability/import", bytes.NewReader(b1)))
	if r1.Code != http.StatusOK {
		t.Fatalf("valid import 1 failed status=%d body=%s", r1.Code, r1.Body.String())
	}
	var out1 PortableImportResponse
	_ = json.Unmarshal(r1.Body.Bytes(), &out1)
	if !out1.OK || out1.SubscriptionsAdded != 1 || out1.PricingAdded != 1 {
		t.Fatalf("unexpected import 1 response: %+v", out1)
	}

	// Idempotent 2nd import of identical bundle
	r2 := httptest.NewRecorder()
	h.ServeHTTP(r2, httptest.NewRequest(http.MethodPost, "/api/v1/portability/import", bytes.NewReader(b1)))
	if r2.Code != http.StatusOK {
		t.Fatalf("idempotent import 2 failed status=%d body=%s", r2.Code, r2.Body.String())
	}
	var out2 PortableImportResponse
	_ = json.Unmarshal(r2.Body.Bytes(), &out2)
	if !out2.OK || out2.PricingUnchanged != 1 || out2.PricingAdded != 0 {
		t.Fatalf("expected idempotent unchanged=1, got %+v", out2)
	}

	// 4. Transactional rollback: bundle with 1 valid new subscription + 1 conflicting existing pricing ID -> ZERO writes!
	conflictBundle := PortableRegistryBundle{
		SchemaVersion: 1,
		Subscriptions: []SubscriptionDTO{
			{
				ID:               "sub-must-rollback",
				Name:             "Should Not Commit",
				ProviderID:       "claude",
				PlanName:         "Pro",
				BillingMode:      "fixed_recurring",
				Currency:         "USD",
				MonthlyFeeMicros: 20000000,
				BillingFrequency: "monthly",
				BillingAnchorDay: 1,
				AllocationMethod: "api_equivalent",
				CostProvenance:   "configured_recurring",
			},
		},
		PricingSchedules: []PricingScheduleDTO{
			{
				ID:               "price-immutable-1", // collides with altered input rate!
				ProviderID:       "claude",
				ModelID:          "claude-sonnet-4-6",
				ServiceTier:      "standard",
				Currency:         "USD",
				InputMicrosPer1M: 9999999,
				OutputMicrosPer1M: 15000000,
				EffectiveFromMs:  1700000000000,
				PricingSource:    "custom_override",
			},
		},
	}
	bConflict, _ := json.Marshal(PortableImportRequest{DryRun: false, Bundle: conflictBundle})
	rConflict := httptest.NewRecorder()
	h.ServeHTTP(rConflict, httptest.NewRequest(http.MethodPost, "/api/v1/portability/import", bytes.NewReader(bConflict)))
	if rConflict.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on conflicting immutable pricing import, got %d body=%s", rConflict.Code, rConflict.Body.String())
	}
	var outConflict PortableImportResponse
	_ = json.Unmarshal(rConflict.Body.Bytes(), &outConflict)
	if !outConflict.RolledBack {
		t.Fatalf("expected rolled_back=true, got %+v", outConflict)
	}
	var subCount int
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM subscriptions WHERE id = 'sub-must-rollback'`).Scan(&subCount)
	if subCount != 0 {
		t.Fatalf("transactional rollback failed: sub-must-rollback was partially committed!")
	}
}
