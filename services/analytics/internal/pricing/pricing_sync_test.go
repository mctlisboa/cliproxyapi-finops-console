package pricing_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
	"github.com/cliproxyapi-finops/analytics/internal/pricing"
)

const modelsDevFixture = `{
  "anthropic": {
    "id": "anthropic",
    "name": "Anthropic",
    "models": {
      "claude-sonnet-4-6": {
        "id": "claude-sonnet-4-6",
        "name": "Claude Sonnet 4.6",
        "cost": {
          "input": 3,
          "output": 15,
          "cache_read": 0.3,
          "cache_write": 3.75,
          "context_over_200k": {
            "input": 6,
            "output": 22.5,
            "cache_read": 0.6,
            "cache_write": 7.5
          }
        }
      }
    }
  },
  "openai": {
    "id": "openai",
    "name": "OpenAI",
    "models": {
      "gpt-5.4": {
        "id": "gpt-5.4",
        "name": "GPT-5.4",
        "cost": {
          "input": 2.5,
          "output": 15,
          "cache_read": 0.25,
          "tiers": [
            {
              "tier": { "type": "context", "size": 272000 },
              "input": 5,
              "output": 22.5,
              "cache_read": 0.5
            }
          ]
        }
      },
      "gpt-free-test": {
        "id": "gpt-free-test",
        "name": "Free Model",
        "cost": {
          "input": 0,
          "output": 0
        }
      }
    }
  }
}`

const openRouterFixture = `{
  "data": [
    {
      "id": "anthropic/claude-sonnet-4.6",
      "name": "Anthropic: Claude Sonnet 4.6",
      "pricing": {
        "prompt": "0.000003",
        "completion": "0.000015",
        "input_cache_read": "0.0000003",
        "input_cache_write": "0.00000375",
        "input_cache_write_1h": "0.000006",
        "web_search": "0.01"
      }
    },
    {
      "id": "deepseek/deepseek-r1",
      "name": "DeepSeek R1",
      "pricing": {
        "prompt": "5.5e-7",
        "completion": "2.19e-6",
        "internal_reasoning": "2.19e-6"
      }
    },
    {
      "id": "openrouter/auto",
      "name": "Auto Router",
      "pricing": {
        "prompt": "-1",
        "completion": "-1"
      }
    }
  ]
}`

func TestDecimalParsingAndExactUnitConversion(t *testing.T) {
	// 1. models.dev USD/1M -> micros/1M (scale 10^6)
	r := pricing.ParseDecimalToMicrosPer1M("3", 6)
	if r.Kind != pricing.RatePresent || r.MicrosPer1M != 3_000_000 {
		t.Fatalf("expected 3_000_000, got %+v", r)
	}
	// 2. OpenRouter USD/1 token -> micros/1M (scale 10^12)
	r = pricing.ParseDecimalToMicrosPer1M("0.000003", 12)
	if r.Kind != pricing.RatePresent || r.MicrosPer1M != 3_000_000 {
		t.Fatalf("expected 3_000_000, got %+v", r)
	}
	// 3. Scientific notation
	r = pricing.ParseDecimalToMicrosPer1M("5.5e-7", 12)
	if r.Kind != pricing.RatePresent || r.MicrosPer1M != 550_000 {
		t.Fatalf("expected 550_000 for 5.5e-7/token, got %+v", r)
	}
	// 4. Free zero
	r = pricing.ParseDecimalToMicrosPer1M("0", 12)
	if r.Kind != pricing.RateFree || r.MicrosPer1M != 0 {
		t.Fatalf("expected free 0, got %+v", r)
	}
	// 5. Dynamic sentinel (-1)
	r = pricing.ParseDecimalToMicrosPer1M("-1", 12)
	if r.Kind != pricing.RateDynamic {
		t.Fatalf("expected dynamic sentinel for -1, got %+v", r)
	}
	// 6. Null / absent
	r = pricing.ParseDecimalToMicrosPer1M("", 12)
	if r.Kind != pricing.RateAbsent {
		t.Fatalf("expected absent for empty string, got %+v", r)
	}
	// 7. Malformed & overflow rejected
	if r := pricing.ParseDecimalToMicrosPer1M("not-a-number", 12); r.Kind != pricing.RateInvalid {
		t.Fatalf("expected RateInvalid for malformed decimal, got %+v", r)
	}
	if r := pricing.ParseDecimalToMicrosPer1M("999999999999999999999999", 12); r.Kind != pricing.RateOverflow {
		t.Fatalf("expected RateOverflow, got %+v", r)
	}
}

func TestBothFeedsProduceExactSixDollarsFor1MInputAnd200KOutput(t *testing.T) {
	mdRes, err := pricing.ParseModelsDev([]byte(modelsDevFixture), nil)
	if err != nil {
		t.Fatalf("ParseModelsDev: %v", err)
	}
	orRes, err := pricing.ParseOpenRouter([]byte(openRouterFixture), nil)
	if err != nil {
		t.Fatalf("ParseOpenRouter: %v", err)
	}

	var mdBase, mdOver200k, orBase *pricing.StagedQuote
	for i := range mdRes.Quotes {
		r := &mdRes.Quotes[i]
		if r.LocalProviderID == "claude" && r.LocalModelID == "claude-sonnet-4-6" && r.ContextTierMinTokens == 0 {
			mdBase = r
		}
		if r.LocalProviderID == "claude" && r.LocalModelID == "claude-sonnet-4-6" && r.ContextTierMinTokens == 200_000 {
			mdOver200k = r
		}
	}
	for i := range orRes.Quotes {
		r := &orRes.Quotes[i]
		if r.LocalProviderID == "claude" && r.LocalModelID == "claude-sonnet-4-6" {
			orBase = r
		}
	}
	if mdBase == nil || mdOver200k == nil || orBase == nil {
		t.Fatalf("expected claude-sonnet-4-6 base + over200k in models.dev and base in openrouter: md=%v md200=%v or=%v", mdBase != nil, mdOver200k != nil, orBase != nil)
	}

	// Exact math: 1,000,000 input ($3.00) + 200,000 output ($3.00) == $6.00 (6_000_000 micros)
	b := engine.CanonicalTokenBreakdown{
		Quality:               engine.TokenQualityComplete,
		InputUncachedTokens:   1_000_000,
		OutputNonReasonTokens: 200_000,
		TotalTokens:           1_200_000,
	}
	toSched := func(q *pricing.StagedQuote) *engine.PricingSchedule {
		return &engine.PricingSchedule{
			ID:                      q.LocalProviderID + ":" + q.LocalModelID,
			ProviderID:              q.LocalProviderID,
			ModelID:                 q.LocalModelID,
			Currency:                q.Currency,
			InputMicrosPer1M:        q.InputMicrosPer1M,
			OutputMicrosPer1M:       q.OutputMicrosPer1M,
			CacheReadMicrosPer1M:    q.CacheReadMicrosPer1M,
			CacheWrite5mMicrosPer1M: q.CacheWrite5mMicrosPer1M,
			CacheWrite1hMicrosPer1M: q.CacheWrite1hMicrosPer1M,
			ReasoningMicrosPer1M:    q.ReasoningMicrosPer1M,
			PricingSource:           q.PricingSource,
			CacheWrite5mSupported:   q.CacheWrite5mSupported,
			CacheWrite1hSupported:   q.CacheWrite1hSupported,
			ReasoningRateMode:       q.ReasoningRateMode,
			Status:                  q.Status,
		}
	}

	resMD := engine.PriceEvent(b, toSched(mdBase), false)
	resOR := engine.PriceEvent(b, toSched(orBase), false)
	if resMD.Micros == nil || *resMD.Micros != 6_000_000 {
		t.Fatalf("models.dev expected exact 6_000_000 micros ($6.00), got %+v", resMD)
	}
	if resOR.Micros == nil || *resOR.Micros != 6_000_000 {
		t.Fatalf("openrouter expected exact 6_000_000 micros ($6.00), got %+v", resOR)
	}

	// Verify models.dev NEVER copies generic cache_write into 1h cache write!
	if mdBase.CacheWrite1hSupported {
		t.Fatalf("models.dev MUST NOT fabricate 1h cache write support from generic cache_write")
	}
	b1h := b
	b1h.CacheWrite1hTokens = 50_000
	res1hMD := engine.PriceEvent(b1h, toSched(mdBase), false)
	if res1hMD.Status != engine.PricingStatusPartialUnsupported || res1hMD.Micros != nil {
		t.Fatalf("expected partial_unsupported with nil micros when 1h cache write is used against models.dev quote, got %+v", res1hMD)
	}
	// OpenRouter HAS explicit input_cache_write_1h ("0.000006" = $6/1M -> 50k = $0.30 = 300_000 micros)
	res1hOR := engine.PriceEvent(b1h, toSched(orBase), false)
	if res1hOR.Status != engine.PricingStatusPriced || res1hOR.Micros == nil || *res1hOR.Micros != 6_300_000 {
		t.Fatalf("expected OpenRouter 1h cache write priced at 6_300_000 micros, got %+v", res1hOR)
	}

	// Verify openrouter/auto (-1 sentinel) is marked unsupported
	foundAuto := false
	for _, r := range orRes.Quotes {
		if r.LocalModelID == "openrouter/auto" {
			foundAuto = true
			if r.Status != "unsupported" {
				t.Fatalf("expected openrouter/auto (-1) to be status=unsupported, got %s", r.Status)
			}
		}
	}
	if !foundAuto {
		t.Fatalf("expected openrouter/auto record in parsed quotes")
	}
}

func TestPricingSyncPrecedenceFallbackOutageQuarantineLeaseAndOverrideProtection(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "sync.db")

	var mdFail atomic.Bool
	var orFail atomic.Bool
	var mdCorrupt atomic.Bool
	var mdSlow atomic.Bool
	var mdCalls atomic.Int32
	var orCalls atomic.Int32

	mdSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mdCalls.Add(1)
		if mdSlow.Load() {
			time.Sleep(150 * time.Millisecond)
		}
		if mdFail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if mdCorrupt.Load() {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"anthropic": {"models": {TRUNCATED`))
			return
		}
		if r.Header.Get("If-None-Match") == `"etag-v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"etag-v1"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(modelsDevFixture))
	}))
	defer mdSrv.Close()

	orSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		orCalls.Add(1)
		if orFail.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(openRouterFixture))
	}))
	defer orSrv.Close()

	store, err := db.Open(ctx, "sqlite", dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer store.Close()

	cfg := config.Config{
		DBDriver:                "sqlite",
		DBDSN:                   dbPath,
		PricingPrimaryURL:       mdSrv.URL,
		PricingFallbackURL:      orSrv.URL,
		PricingSyncInterval:     24 * time.Hour,
		PricingStaleAfter:       48 * time.Hour,
		PricingHTTPTimeout:      5 * time.Second,
		PricingMaxResponseBytes: 16 << 20,
	}

	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	syncer := pricing.NewSyncer(cfg, store, "worker-1")
	syncer.SetClock(func() time.Time { return now })

	// Insert a manual override BEFORE syncing to verify automated sync NEVER overwrites it!
	_, err = store.SQL.ExecContext(ctx, `
		INSERT INTO pricing_schedules(
			id, provider_id, model_id, source_provider_id, source_model_id, match_reason, unit,
			service_tier, context_tier_min_tokens, currency,
			input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
			cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m,
			effective_from, pricing_source, version, observed_at, validated_at, is_legacy_baseline, status, notes
		) VALUES(
			'override-claude-sonnet', 'claude', 'claude-sonnet-4-6', 'claude', 'claude-sonnet-4-6', 'manual_override', 'usd_per_1m_tokens',
			'standard', 0, 'USD', 99000000, 199000000, 0, 0, 0, ?, 'custom_override', 1, ?, ?, 0, 'active', 'Contract rate'
		)
	`, now.UnixMilli(), now.UnixMilli(), now.UnixMilli())
	if err != nil {
		t.Fatalf("insert override: %v", err)
	}

	// 1. Normal sync: both models.dev (primary) and OpenRouter (fallback) succeed
	run1, err := syncer.SyncNow(ctx, "manual")
	if err != nil {
		t.Fatalf("sync 1 failed: %v", err)
	}
	if run1.Status != "success" || run1.PrimaryStatus != "ok" || run1.FallbackStatus != "ok" {
		t.Fatalf("unexpected run1: %+v", run1)
	}

	// Verify manual override was completely untouched
	var ovInput int64
	if err := store.SQL.QueryRowContext(ctx, `SELECT input_micros_per_1m FROM pricing_schedules WHERE id='override-claude-sonnet'`).Scan(&ovInput); err != nil || ovInput != 99_000_000 {
		t.Fatalf("manual override was mutated or deleted: err=%v input=%d", err, ovInput)
	}
	// Verify deepseek-r1 (absent from models.dev fixture) was imported from OpenRouter as openrouter_estimate
	var fbSource string
	if err := store.SQL.QueryRowContext(ctx, `SELECT pricing_source FROM pricing_schedules WHERE provider_id='deepseek' AND model_id='deepseek-r1' AND status='active'`).Scan(&fbSource); err != nil || fbSource != "openrouter_estimate" {
		t.Fatalf("expected deepseek/deepseek-r1 as openrouter_estimate, got err=%v src=%q", err, fbSource)
	}

	// 2. Idempotent replay (models.dev returns 304 Not Modified, OpenRouter unchanged body) -> 0 inserted/updated!
	now = now.Add(1 * time.Hour)
	run2, err := syncer.SyncNow(ctx, "manual")
	if err != nil {
		t.Fatalf("sync 2 failed: %v", err)
	}
	if run2.PrimaryStatus != "not_modified" || run2.AddedCount != 0 || run2.UpdatedCount != 0 {
		t.Fatalf("expected idempotent replay with 0 inserts/updates, got %+v", run2)
	}

	// 3. Malformed/truncated primary payload -> quarantined, prior valid models_dev rows preserved!
	now = now.Add(1 * time.Hour)
	mdCorrupt.Store(true)
	run3, err := syncer.SyncNow(ctx, "manual")
	if err != nil {
		t.Fatalf("sync 3 returned hard error: %v", err)
	}
	if run3.PrimaryStatus != "quarantined" {
		t.Fatalf("expected primary quarantined on truncated payload, got %+v", run3)
	}
	var mdActiveCount int64
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM pricing_schedules WHERE pricing_source='models_dev' AND effective_to IS NULL`).Scan(&mdActiveCount)
	if mdActiveCount == 0 {
		t.Fatalf("quarantined payload MUST preserve previously valid models_dev quotes!")
	}
	mdCorrupt.Store(false)

	// 4. Dual outage -> returns degraded/failed run while preserving cached quotes
	now = now.Add(1 * time.Hour)
	mdFail.Store(true)
	orFail.Store(true)
	run4, err := syncer.SyncNow(ctx, "manual")
	if err != nil {
		t.Fatalf("sync 4 returned hard error: %v", err)
	}
	if run4.Status != "failed" {
		t.Fatalf("expected failed status during dual outage, got %+v", run4)
	}
	_ = store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM pricing_schedules WHERE pricing_source='models_dev' AND effective_to IS NULL`).Scan(&mdActiveCount)
	if mdActiveCount == 0 {
		t.Fatalf("dual outage MUST preserve cached quotes!")
	}

	// 5. Primary recovery
	mdFail.Store(false)
	orFail.Store(false)
	now = now.Add(1 * time.Hour)
	run5, err := syncer.SyncNow(ctx, "manual")
	if err != nil || run5.Status != "success" {
		t.Fatalf("expected recovery sync to succeed, got run=%+v err=%v", run5, err)
	}

	// 6. Concurrent sync lease coordination: second worker gets ErrSyncAlreadyRunning
	mdSlow.Store(true)
	syncer2 := pricing.NewSyncer(cfg, store, "worker-2")
	syncer2.SetClock(func() time.Time { return now })
	doneCh := make(chan error, 1)
	go func() {
		_, e := syncer.SyncNow(ctx, "manual")
		doneCh <- e
	}()
	time.Sleep(30 * time.Millisecond)
	_, err2 := syncer2.SyncNow(ctx, "manual")
	if err2 != pricing.ErrSyncAlreadyRunning {
		t.Fatalf("expected ErrSyncAlreadyRunning for concurrent worker, got %v", err2)
	}
	<-doneCh
	mdSlow.Store(false)

	// 7. Offline restart: reopen DB in offline mode -> ZERO HTTP requests, persisted quotes intact!
	beforeMD := mdCalls.Load()
	beforeOR := orCalls.Load()
	_ = store.Close()

	store2, err := db.Open(ctx, "sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer store2.Close()
	cfgOffline := cfg
	cfgOffline.PricingSyncOffline = true
	syncerOff := pricing.NewSyncer(cfgOffline, store2, "worker-offline")
	syncerOff.Start(ctx)
	time.Sleep(30 * time.Millisecond)
	if mdCalls.Load() != beforeMD || orCalls.Load() != beforeOR {
		t.Fatalf("offline mode made external HTTP calls! md=%d->%d or=%d->%d", beforeMD, mdCalls.Load(), beforeOR, orCalls.Load())
	}
	st := syncerOff.GetStatus(ctx)
	if !st.OfflineMode {
		t.Fatalf("expected offline_mode=true, got %+v", st)
	}
	var persistedActive int64
	_ = store2.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM pricing_schedules WHERE pricing_source='models_dev' AND effective_to IS NULL`).Scan(&persistedActive)
	if persistedActive == 0 {
		t.Fatalf("expected persisted models_dev quotes to survive offline restart")
	}
}
