package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/api"
	"github.com/cliproxyapi-finops/analytics/internal/collector"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

func TestAnalyticsEndToEndPersistenceZeroSecretAndReconciliation(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "analytics.db")
	rawSecretKey := "sk-cpa-super-secret-client-key-999"

	cfg := config.Config{
		DBDriver:         "sqlite",
		DBDSN:            dbPath,
		HMACSalt:         "test-salt-32-bytes-0123456789abcdef",
		BackupDir:        filepath.Join(tmpDir, "backups"),
		RetentionDaysRaw: 180,
		ProxyInstanceID:  "proxy-test",
	}

	store, err := db.Open(ctx, cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	srv := api.NewServer(cfg, store)
	ts := httptest.NewServer(srv.Handler())

	// 1. Register a subscription ($200/mo Claude Max)
	subBody, _ := json.Marshal(api.SubscriptionDTO{
		ID:               "sub-claude-max-1",
		Name:             "Claude Max #1 (Core)",
		ProviderID:       "claude",
		PlanName:         "Claude Max 20x",
		BillingMode:      "fixed_recurring",
		Currency:         "USD",
		MonthlyFeeMicros: 200_000_000,
		BillingFrequency: "monthly",
		BillingAnchorDay: 1,
		CostProvenance:   "configured_recurring",
		AllocationMethod: "api_equivalent",
	})
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/subscriptions/sub-claude-max-1", bytes.NewReader(subBody))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("upsert sub failed: err=%v status=%v", err, resp)
	}
	resp.Body.Close()

	// 2. Hash client key server-side & bind identity (verify raw key never stored!)
	hashResp, err := http.Post(ts.URL+"/api/v1/client-identities/hash", "application/json", strings.NewReader(`{"raw_key":"`+rawSecretKey+`"}`))
	if err != nil || hashResp.StatusCode != 200 {
		t.Fatalf("hash key failed: %v", err)
	}
	var hashData struct {
		ClientKeyHash string `json:"client_key_hash"`
	}
	_ = json.NewDecoder(hashResp.Body).Decode(&hashData)
	hashResp.Body.Close()

	if hashData.ClientKeyHash != engine.HMACKeyHash(cfg.HMACSalt, rawSecretKey) {
		t.Fatalf("unexpected hash: %s", hashData.ClientKeyHash)
	}

	identBody, _ := json.Marshal(api.ClientIdentityDTO{
		ID:            "ci-claude-code-credvia",
		ClientKeyHash: hashData.ClientKeyHash,
		KeyLabel:      "Claude Code / Credvia",
		HarnessID:     "claude-code",
		ProjectID:     "credvia",
		AgentID:       "credvia-interactive",
		Team:          "platform",
		Environment:   "development",
		CostCentre:    "ENG-AI",
		Status:        "active",
	})
	req, _ = http.NewRequest(http.MethodPut, ts.URL+"/api/v1/client-identities/ci-claude-code-credvia", bytes.NewReader(identBody))
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("upsert identity failed: err=%v", err)
	}
	resp.Body.Close()

	// Verify raw API key is rejected directly on identity endpoint
	badIdent, _ := json.Marshal(api.ClientIdentityDTO{ID: "ci-bad", ClientKeyHash: rawSecretKey})
	req, _ = http.NewRequest(http.MethodPut, ts.URL+"/api/v1/client-identities/ci-bad", bytes.NewReader(badIdent))
	resp, _ = http.DefaultClient.Do(req)
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 rejecting raw sk- key, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// 3. Ingest a batch with: (a) priced Claude event, (b) duplicate request_id, (c) unpriced Kimi model, (d) secret header attempt
	now := time.Now().UnixMilli()
	batch := api.IngestBatchRequest{
		CollectorVersion: "1.0.0",
		ProxyInstanceID:  "proxy-test",
		CollectionSource: "native_plugin",
		Events: []api.IngestUsageEvent{
			{
				RequestID:           "req-001",
				RequestedAtMs:       now - 10_000,
				ProviderID:          "claude",
				ExecutedModel:       "claude-opus-4-6",
				ClientKeyHash:       hashData.ClientKeyHash,
				LatencyMs:           1420,
				InputTokens:         100_000,
				OutputTokens:        20_000,
				CacheReadTokens:     200_000,
				CacheCreationTokens: 10_000,
				TotalTokens:         330_000,
				SafeHeaders: map[string]string{
					"Authorization": "Bearer DO_NOT_STORE_THIS_SECRET",
					"Retry-After":   "5",
				},
			},
			// Exact duplicate request_id -> must be deduplicated!
			{
				RequestID:     "req-001",
				RequestedAtMs: now - 10_000,
				ProviderID:    "claude",
				ExecutedModel: "claude-opus-4-6",
				InputTokens:   100_000,
				OutputTokens:  20_000,
				TotalTokens:   120_000,
			},
			// Unpriced model -> api_equiv_micros MUST be nil (never 0!)
			{
				RequestID:     "req-002-unpriced",
				RequestedAtMs: now - 5_000,
				ProviderID:    "kimi",
				ExecutedModel: "kimi-k2.5-preview",
				LatencyMs:     950,
				InputTokens:   50_000,
				OutputTokens:  5_000,
				TotalTokens:   55_000,
			},
		},
	}
	bBytes, _ := json.Marshal(batch)
	ingResp, err := http.Post(ts.URL+"/api/v1/ingest/usage-batch", "application/json", bytes.NewReader(bBytes))
	if err != nil || ingResp.StatusCode != 200 {
		t.Fatalf("ingest failed: err=%v", err)
	}
	var ingOut struct {
		Accepted     int `json:"accepted"`
		Deduplicated int `json:"deduplicated"`
	}
	_ = json.NewDecoder(ingResp.Body).Decode(&ingOut)
	ingResp.Body.Close()
	if ingOut.Accepted != 2 || ingOut.Deduplicated != 1 {
		t.Fatalf("expected accepted=2 dedup=1, got %+v", ingOut)
	}

	// 4. Close server and SQLite DB completely, then reopen -> verify persistence across restarts!
	ts.Close()
	_ = store.Close()

	// Also verify zero raw secrets anywhere in the SQLite file bytes!
	dbRawBytes, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read sqlite file: %v", err)
	}
	if bytes.Contains(dbRawBytes, []byte(rawSecretKey)) || bytes.Contains(dbRawBytes, []byte("DO_NOT_STORE_THIS_SECRET")) {
		t.Fatalf("SECURITY FAILURE: raw credential found inside SQLite database file!")
	}

	store2, err := db.Open(ctx, cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer store2.Close()
	srv2 := api.NewServer(cfg, store2)
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	// 5. Verify summary reconciliation and unpriced coverage after restart
	sumResp, err := http.Get(ts2.URL + "/api/v1/summary")
	if err != nil || sumResp.StatusCode != 200 {
		t.Fatalf("summary failed: %v", err)
	}
	var sumData struct {
		Overview struct {
			TotalRequests       int64   `json:"total_requests"`
			PricingCoveragePct  float64 `json:"pricing_coverage_pct"`
			AttributionCovPct   float64 `json:"attribution_coverage_pct"`
			APIEquivMicros      int64   `json:"api_equiv_micros"`
		} `json:"overview"`
		Reconciliation struct {
			ResidualMicros int64 `json:"residual_micros"`
			Reconciled     bool  `json:"reconciled"`
		} `json:"reconciliation"`
	}
	_ = json.NewDecoder(sumResp.Body).Decode(&sumData)
	sumResp.Body.Close()

	if sumData.Overview.TotalRequests != 2 {
		t.Fatalf("expected 2 persisted requests after restart, got %d", sumData.Overview.TotalRequests)
	}
	if sumData.Overview.PricingCoveragePct != 50.0 {
		t.Fatalf("expected 50.0%% pricing coverage (1 priced, 1 unpriced), got %.1f%%", sumData.Overview.PricingCoveragePct)
	}
	if !sumData.Reconciliation.Reconciled || sumData.Reconciliation.ResidualMicros != 0 {
		t.Fatalf("reconciliation failed: %+v", sumData.Reconciliation)
	}

	// 6. Verify single-consumer Queue Collector lease blocks a second concurrent consumer
	qc1 := collector.NewQueueCollector(cfg, store2, "collector-A", srv2.IngestFromQueue)
	qc2 := collector.NewQueueCollector(cfg, store2, "collector-B", srv2.IngestFromQueue)
	ok1, err1 := qc1.AcquireOrRenewLease(ctx, 30*time.Second)
	ok2, err2 := qc2.AcquireOrRenewLease(ctx, 30*time.Second)
	if !ok1 || err1 != nil {
		t.Fatalf("collector A should acquire lease: ok=%v err=%v", ok1, err1)
	}
	if ok2 || err2 != nil {
		t.Fatalf("collector B MUST be blocked by active lease: ok=%v err=%v", ok2, err2)
	}

	// 7. Verify online SQLite VACUUM INTO backup endpoint
	bResp, err := http.Post(ts2.URL+"/api/v1/backup", "application/json", nil)
	if err != nil || bResp.StatusCode != 200 {
		t.Fatalf("backup failed: err=%v", err)
	}
	bResp.Body.Close()
}
