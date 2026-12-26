package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestSanitizationStripsRawCredentialsAndFailureBody(t *testing.T) {
	rawKey := "sk-secret-client-token-12345"
	ev := normalizeRecord("proxy-1", "test-salt", UpstreamUsageRecord{
		RequestID: "req-abc",
		Provider:  "claude",
		Model:     "claude-opus-4-6",
		APIKey:    rawKey,
		SessionID: "sess-sensitive-99",
		Failed:    true,
		Failure: UpstreamUsageFailure{
			StatusCode: 429,
			Body:       "Rate limit exceeded for prompt: SECRET PROMPT TEXT",
		},
		ResponseHeaders: http.Header{
			"Authorization":                {"Bearer DO-NOT-LEAK"},
			"Set-Cookie":                   {"sid=secret"},
			"Anthropic-Ratelimit-Remaining": {"100"},
			"Retry-After":                  {"8"},
		},
	})
	if ev.ClientKeyHash == "" || ev.ClientKeyHash == rawKey {
		t.Fatalf("client key was not HMAC hashed!")
	}
	if ev.FailureCategory != "rate_limit" {
		t.Fatalf("expected failure_category=rate_limit, got %q", ev.FailureCategory)
	}
	if _, leaked := ev.SafeHeaders["authorization"]; leaked {
		t.Fatalf("authorization header leaked!")
	}
	if ev.SafeHeaders["retry-after"] != "8" {
		t.Fatalf("expected allowlisted retry-after header")
	}
	rawJSON, _ := json.Marshal(ev)
	if containsBytes(rawJSON, []byte(rawKey)) || containsBytes(rawJSON, []byte("SECRET PROMPT TEXT")) || containsBytes(rawJSON, []byte("DO-NOT-LEAK")) {
		t.Fatalf("SECURITY FAILURE: sensitive data leaked into normalized event: %s", string(rawJSON))
	}
}

func TestOutageSpoolAndAutomaticReplay(t *testing.T) {
	var failMode atomic.Bool
	failMode.Store(true)
	var received atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/ingest/usage-batch" {
			if failMode.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			var body struct {
				Events []NormalizedEvent `json:"events"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			received.Add(int64(len(body.Events)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"accepted":1}`))
		}
	}))
	defer srv.Close()

	cfg := PluginConfig{
		AnalyticsEndpoint: srv.URL,
		HMACSalt:          "salt-outage-test",
		ProxyInstanceID:   "proxy-outage",
		SpoolDir:          t.TempDir(),
		MaxSpoolMB:        4,
		BufferSize:        256,
		BatchSize:         10,
		FlushInterval:     80 * time.Millisecond,
	}
	c := NewCollector(cfg)
	c.Start()
	defer c.Stop()

	for i := 0; i < 5; i++ {
		c.Enqueue(UpstreamUsageRecord{
			RequestID: "req-outage-" + string(rune('a'+i)),
			Provider:  "codex",
			Model:     "gpt-5.4",
			Detail:    UpstreamUsageDetail{InputTokens: 100, OutputTokens: 50, TotalTokens: 150},
		})
	}

	// Wait for failed flush to spill to disk spool
	time.Sleep(220 * time.Millisecond)
	if c.spool.SizeBytes() == 0 {
		t.Fatalf("expected non-zero spool bytes during analytics outage")
	}
	if snap := c.HealthSnapshot(); snap["status"] != "spooling" {
		t.Fatalf("expected status=spooling, got %v", snap["status"])
	}

	// Recover analytics service -> spool should drain automatically!
	failMode.Store(false)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if received.Load() >= 5 && c.spool.SizeBytes() == 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if received.Load() < 5 || c.spool.SizeBytes() != 0 {
		t.Fatalf("spool replay failed: received=%d spoolBytes=%d", received.Load(), c.spool.SizeBytes())
	}
}

func TestRPCRegisterAndManagementHealth(t *testing.T) {
	raw, ok := handleRPC("plugin.register", []byte(`{"schema_version":16}`))
	if !ok {
		t.Fatalf("plugin.register failed: %s", string(raw))
	}
	defer cliproxyPluginShutdown()

	var env rpcEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || !env.OK {
		t.Fatalf("invalid register envelope: %s", string(raw))
	}
	regRoutes, ok := handleRPC("management.register", []byte(`{}`))
	if !ok || !containsBytes(regRoutes, []byte("finops-usage-observer/health")) {
		t.Fatalf("management.register missing health route: %s", string(regRoutes))
	}
	healthRaw, ok := handleRPC("management.handle", []byte(`{"Method":"GET","Path":"finops-usage-observer/health"}`))
	if !ok || !containsBytes(healthRaw, []byte(`"StatusCode":200`)) {
		t.Fatalf("management.handle failed: %s", string(healthRaw))
	}
	var healthEnv struct {
		OK     bool `json:"ok"`
		Result struct {
			StatusCode int    `json:"StatusCode"`
			Body       string `json:"Body"`
		} `json:"result"`
	}
	if err := json.Unmarshal(healthRaw, &healthEnv); err != nil {
		t.Fatalf("unmarshal health rpc: %v", err)
	}
	bodyBytes, err := base64.StdEncoding.DecodeString(healthEnv.Result.Body)
	if err != nil {
		t.Fatalf("decode base64 health body: %v", err)
	}
	if containsBytes(bodyBytes, []byte("lossless_guarantee")) {
		t.Fatalf("health payload must not claim lossless_guarantee: %s", string(bodyBytes))
	}
	if !containsBytes(bodyBytes, []byte("completeness_pct")) || !containsBytes(bodyBytes, []byte("financial_reporting_status")) {
		t.Fatalf("health payload missing measurable completeness fields: %s", string(bodyBytes))
	}
}

func TestCollectionCompletenessReportsIncompleteOnDrops(t *testing.T) {
	cfg := PluginConfig{
		AnalyticsEndpoint: "",
		HMACSalt:          "salt-drop-test",
		ProxyInstanceID:   "proxy-drop",
		SpoolDir:          t.TempDir(),
		BufferSize:        64,
		BatchSize:         10,
		FlushInterval:     time.Hour,
	}
	c := NewCollector(cfg)
	// Fill bounded channel completely without starting consumer so additional events drop cleanly
	for i := 0; i < 80; i++ {
		c.Enqueue(UpstreamUsageRecord{
			RequestID: "drop-req",
			Provider:  "claude",
			Model:     "claude-sonnet-4-6",
		})
	}
	snap := c.HealthSnapshot()
	if snap["events_received"].(int64) != 80 || snap["events_accepted"].(int64) != 64 || snap["events_dropped"].(int64) != 16 || snap["events_pending"].(int64) != 64 {
		t.Fatalf("unexpected drop/pending counters: %+v", snap)
	}
	// With 64 still pending (0 persisted) and 16 dropped, persisted completeness MUST be 0%, NOT 80%!
	if snap["completeness_pct"].(float64) != 0.0 {
		t.Fatalf("expected 0.0%% persisted completeness while 64 pending and 16 dropped, got %v", snap["completeness_pct"])
	}
	if snap["financial_reporting_status"] != "incomplete" {
		t.Fatalf("expected financial_reporting_status=incomplete, got %v", snap["financial_reporting_status"])
	}

	// Simulate 64 persisted and 0 pending (draining queue) -> 64/(64+16) = 80.0% completeness, still incomplete
	for len(c.queue) > 0 {
		<-c.queue
	}
	c.persisted.Store(64)
	snap2 := c.HealthSnapshot()
	if snap2["completeness_pct"].(float64) != 80.0 || snap2["financial_reporting_status"] != "incomplete" {
		t.Fatalf("expected 80.0%% completeness + incomplete after flush, got %+v", snap2)
	}
}

// BenchmarkUsageHandleCallback measures isolated hot-path overhead of usage.handle.
func BenchmarkUsageHandleCallback(b *testing.B) {
	cfg := defaultPluginConfig()
	cfg.AnalyticsEndpoint = "" // pure hot-path measurement
	cfg.BufferSize = 65536
	cfg.SpoolDir = b.TempDir()
	c := NewCollector(cfg)
	c.Start()
	defer c.Stop()

	payload, _ := json.Marshal(UpstreamUsageRecord{
		RequestID:   "bench-req-id",
		Provider:    "claude",
		Model:       "claude-sonnet-4-6",
		APIKey:      "sk-cpa-bench-client-key",
		RequestedAt: time.Now(),
		Latency:     850 * time.Millisecond,
		TTFT:        190 * time.Millisecond,
		Detail:      UpstreamUsageDetail{InputTokens: 4200, OutputTokens: 800, CacheReadTokens: 12000, TotalTokens: 17000},
	})

	runtimeMu.Lock()
	collector = c
	runtimeMu.Unlock()

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _ = handleRPC("usage.handle", payload)
	}
}

func containsBytes(haystack, needle []byte) bool {
	if len(needle) == 0 {
		return true
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		match := true
		for j := range needle {
			if haystack[i+j] != needle[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
