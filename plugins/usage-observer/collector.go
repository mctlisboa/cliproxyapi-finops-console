package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const PluginVersion = "1.0.0"

type PluginConfig struct {
	AnalyticsEndpoint string
	AnalyticsToken    string
	HMACSalt          string
	ProxyInstanceID   string
	SpoolDir          string
	MaxSpoolMB        int
	BufferSize        int
	BatchSize         int
	FlushInterval     time.Duration
}

func defaultPluginConfig() PluginConfig {
	return PluginConfig{
		AnalyticsEndpoint: strings.TrimRight(envOr("FINOPS_ANALYTICS_ENDPOINT", "http://127.0.0.1:8319"), "/"),
		AnalyticsToken:    os.Getenv("FINOPS_ANALYTICS_TOKEN"),
		HMACSalt:          strings.TrimSpace(os.Getenv("FINOPS_HMAC_SALT")),
		ProxyInstanceID:   envOr("FINOPS_PROXY_INSTANCE_ID", "proxy-primary"),
		SpoolDir:          envOr("FINOPS_SPOOL_DIR", ""),
		MaxSpoolMB:        64,
		BufferSize:        16384,
		BatchSize:         128,
		FlushInterval:     1500 * time.Millisecond,
	}
}

func stripYAMLInlineComment(v string) string {
	v = strings.TrimSpace(v)
	if len(v) == 0 {
		return ""
	}
	if v[0] == '"' || v[0] == '\'' {
		quote := v[0]
		if end := strings.IndexByte(v[1:], quote); end >= 0 {
			return v[1 : end+1]
		}
		return strings.Trim(v, `"'`)
	}
	if idx := strings.Index(v, " #"); idx >= 0 {
		v = strings.TrimSpace(v[:idx])
	}
	return v
}

func parsePluginConfigYAML(raw []byte) PluginConfig {
	cfg := defaultPluginConfig()
	if len(raw) == 0 {
		return cfg
	}
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:colon])
		v := stripYAMLInlineComment(line[colon+1:])
		if v == "" {
			continue
		}
		switch k {
		case "analytics_endpoint":
			cfg.AnalyticsEndpoint = strings.TrimRight(v, "/")
		case "analytics_token_env":
			cfg.AnalyticsToken = os.Getenv(v)
		case "hmac_salt_env":
			cfg.HMACSalt = strings.TrimSpace(os.Getenv(v))
		case "proxy_instance_id":
			cfg.ProxyInstanceID = v
		case "spool_dir":
			cfg.SpoolDir = v
		case "max_spool_mb":
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				cfg.MaxSpoolMB = n
			}
		case "buffer_size":
			if n, err := strconv.Atoi(v); err == nil && n >= 64 {
				cfg.BufferSize = n
			}
		case "flush_interval_ms":
			if n, err := strconv.Atoi(v); err == nil && n >= 100 {
				cfg.FlushInterval = time.Duration(n) * time.Millisecond
			}
		}
	}
	return cfg
}

type Collector struct {
	mu         sync.RWMutex
	cfg        PluginConfig
	queue      chan NormalizedEvent
	spool      *DiskSpool
	httpClient *http.Client
	stopCh     chan struct{}
	doneCh     chan struct{}
	started    bool

	accepted      atomic.Int64
	persisted     atomic.Int64
	rejected      atomic.Int64
	dropped       atomic.Int64
	sent          atomic.Int64
	callbackCount atomic.Int64
	callbackNsSum atomic.Int64

	errMu   sync.RWMutex
	lastErr string
}

func NewCollector(cfg PluginConfig) *Collector {
	if cfg.BufferSize < 64 {
		cfg.BufferSize = 16384
	}
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = 128
	}
	if cfg.FlushInterval <= 0 {
		cfg.FlushInterval = 1500 * time.Millisecond
	}
	return &Collector{
		cfg:        cfg,
		queue:      make(chan NormalizedEvent, cfg.BufferSize),
		spool:      NewDiskSpool(cfg.SpoolDir, cfg.MaxSpoolMB),
		httpClient: &http.Client{Timeout: 5 * time.Second},
		stopCh:     make(chan struct{}),
		doneCh:     make(chan struct{}),
	}
}

func (c *Collector) Start() {
	c.mu.Lock()
	if c.started {
		c.mu.Unlock()
		return
	}
	c.started = true
	c.mu.Unlock()
	go c.runLoop()
}

// Stop terminates the background worker within a strict 2s deadline so CLIProxyAPI
// shutdown or plugin.reconfigure can never hang during an analytics outage.
func (c *Collector) Stop() {
	c.mu.Lock()
	if !c.started {
		c.mu.Unlock()
		return
	}
	c.started = false
	close(c.stopCh)
	c.mu.Unlock()

	select {
	case <-c.doneCh:
	case <-time.After(2 * time.Second):
	}
}

// Enqueue is called on the request-completion hot path (usage.handle).
// It performs zero network/disk I/O and never blocks inference traffic.
func (c *Collector) Enqueue(rec UpstreamUsageRecord) {
	start := time.Now()
	c.mu.RLock()
	instID := c.cfg.ProxyInstanceID
	salt := c.cfg.HMACSalt
	q := c.queue
	c.mu.RUnlock()

	ev := normalizeRecord(instID, salt, rec)
	select {
	case q <- ev:
		c.accepted.Add(1)
	default:
		c.dropped.Add(1)
	}
	c.callbackCount.Add(1)
	c.callbackNsSum.Add(time.Since(start).Nanoseconds())
}

func (c *Collector) HealthSnapshot() map[string]any {
	c.mu.RLock()
	cfg := c.cfg
	qLen := len(c.queue)
	qCap := cap(c.queue)
	c.mu.RUnlock()

	spoolBytes := c.spool.SizeBytes()
	c.errMu.RLock()
	lastErr := c.lastErr
	c.errMu.RUnlock()

	status := "healthy"
	if cfg.HMACSalt == "" {
		status = "degraded"
		if lastErr == "" {
			lastErr = "hmac_salt not configured; client keys omitted until FINOPS_HMAC_SALT is set"
		}
	} else if spoolBytes > 0 {
		status = "spooling"
	} else if lastErr != "" {
		status = "degraded"
	}

	cnt := c.callbackCount.Load()
	var avgUs float64
	if cnt > 0 {
		avgUs = float64(c.callbackNsSum.Load()) / float64(cnt) / 1000.0
	}

	accepted := c.accepted.Load()
	sent := c.sent.Load()
	persisted := c.persisted.Load()
	rejected := c.rejected.Load()
	dropped := c.dropped.Load()
	received := accepted + dropped
	pending := int64(qLen)
	if accepted > persisted+rejected {
		if diff := accepted - (persisted + rejected); diff > pending {
			pending = diff
		}
	}
	completenessPct := 100.0
	denom := persisted + dropped + rejected + pending
	if denom > 0 {
		completenessPct = float64(int64(float64(persisted)*1000000.0/float64(denom))) / 10000.0
	}
	finStatus := "complete"
	if dropped > 0 || rejected > 0 {
		finStatus = "incomplete"
	} else if status != "healthy" || pending > 0 {
		finStatus = "degraded"
	}

	return map[string]any{
		"plugin":                     "finops-usage-observer",
		"version":                    PluginVersion,
		"status":                     status,
		"proxy_instance_id":          cfg.ProxyInstanceID,
		"analytics_endpoint":         cfg.AnalyticsEndpoint,
		"buffer_depth":               qLen,
		"buffer_capacity":            qCap,
		"spool_bytes":                spoolBytes,
		"max_spool_bytes":            int64(cfg.MaxSpoolMB) * 1024 * 1024,
		"events_received":            received,
		"events_accepted":            accepted,
		"events_persisted":           persisted,
		"events_rejected":            rejected,
		"events_sent":                sent,
		"events_pending":             pending,
		"events_dropped":             dropped,
		"completeness_pct":           completenessPct,
		"financial_reporting_status": finStatus,
		"avg_callback_us":            avgUs,
		"last_error":                 lastErr,
	}
}

func (c *Collector) runLoop() {
	defer close(c.doneCh)
	c.mu.RLock()
	flushInterval := c.cfg.FlushInterval
	batchSize := c.cfg.BatchSize
	c.mu.RUnlock()

	flushTicker := time.NewTicker(flushInterval)
	hbTicker := time.NewTicker(15 * time.Second)
	defer flushTicker.Stop()
	defer hbTicker.Stop()

	batch := make([]NormalizedEvent, 0, batchSize)

	flush := func() {
		if c.spool.SizeBytes() > 0 {
			replayed, droppedCorrupt, err := c.spool.Drain(batchSize, c.sendBatch)
			if droppedCorrupt > 0 {
				c.dropped.Add(droppedCorrupt)
			}
			if err == nil && replayed > 0 {
				c.sent.Add(replayed)
				c.setLastErr("")
			} else if err != nil {
				c.setLastErr(err.Error())
			}
		}
		if len(batch) == 0 {
			return
		}
		if err := c.sendBatch(batch); err != nil {
			c.setLastErr(err.Error())
			if d := c.spool.Append(batch); d > 0 {
				c.dropped.Add(d)
			}
		} else {
			c.sent.Add(int64(len(batch)))
			c.setLastErr("")
		}
		batch = batch[:0]
	}

	for {
		select {
		case ev := <-c.queue:
			batch = append(batch, ev)
			if len(batch) >= batchSize {
				flush()
			}
		case <-flushTicker.C:
			flush()
		case <-hbTicker.C:
			c.sendHeartbeat()
		case <-c.stopCh:
			// On shutdown, drain queue straight into local spool without blocking on network timeouts
			for {
				select {
				case ev := <-c.queue:
					batch = append(batch, ev)
				default:
					if len(batch) > 0 {
						if err := c.sendBatchWithTimeout(batch, 800*time.Millisecond); err != nil {
							if d := c.spool.Append(batch); d > 0 {
								c.dropped.Add(d)
							}
						} else {
							c.sent.Add(int64(len(batch)))
						}
					}
					return
				}
			}
		}
	}
}

func (c *Collector) sendBatch(events []NormalizedEvent) error {
	return c.sendBatchWithTimeout(events, 5*time.Second)
}

func (c *Collector) sendBatchWithTimeout(events []NormalizedEvent, timeout time.Duration) error {
	c.mu.RLock()
	endpoint := c.cfg.AnalyticsEndpoint
	token := c.cfg.AnalyticsToken
	instID := c.cfg.ProxyInstanceID
	c.mu.RUnlock()

	if endpoint == "" {
		return fmt.Errorf("analytics_endpoint not configured")
	}

	payload, err := json.Marshal(map[string]any{
		"collector_version": PluginVersion,
		"proxy_instance_id": instID,
		"collection_source": "native_plugin",
		"events":            events,
	})
	if err != nil {
		return err
	}

	req, err := http.NewRequest(http.MethodPost, endpoint+"/api/v1/ingest/usage-batch", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	client := c.httpClient
	if timeout != client.Timeout {
		client = &http.Client{Timeout: timeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("analytics ingest HTTP %d", resp.StatusCode)
	}
	var ack struct {
		Accepted     int64 `json:"accepted"`
		Deduplicated int64 `json:"deduplicated"`
		Rejected     int64 `json:"rejected"`
	}
	if json.Unmarshal(respBytes, &ack) == nil && (ack.Accepted > 0 || ack.Deduplicated > 0 || ack.Rejected > 0) {
		c.persisted.Add(ack.Accepted + ack.Deduplicated)
		c.rejected.Add(ack.Rejected)
	} else {
		c.persisted.Add(int64(len(events)))
	}
	return nil
}

func (c *Collector) sendHeartbeat() {
	c.mu.RLock()
	endpoint := c.cfg.AnalyticsEndpoint
	token := c.cfg.AnalyticsToken
	c.mu.RUnlock()
	if endpoint == "" {
		return
	}
	snap := c.HealthSnapshot()
	payload, err := json.Marshal(map[string]any{
		"proxy_instance_id":          snap["proxy_instance_id"],
		"collector_kind":             "native_plugin",
		"collector_version":          PluginVersion,
		"status":                     snap["status"],
		"buffer_depth":               snap["buffer_depth"],
		"spool_bytes":                snap["spool_bytes"],
		"events_received":            snap["events_received"],
		"events_accepted":            snap["events_accepted"],
		"events_persisted":           snap["events_persisted"],
		"events_rejected":            snap["events_rejected"],
		"events_pending":             snap["events_pending"],
		"events_dropped":             snap["events_dropped"],
		"completeness_pct":           snap["completeness_pct"],
		"financial_reporting_status": snap["financial_reporting_status"],
		"avg_callback_us":            snap["avg_callback_us"],
		"last_error":                 snap["last_error"],
	})
	if err != nil {
		return
	}
	req, err := http.NewRequest(http.MethodPost, endpoint+"/api/v1/ingest/heartbeat", bytes.NewReader(payload))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.httpClient.Do(req)
	if err == nil && resp != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		_ = resp.Body.Close()
	}
}

func (c *Collector) setLastErr(msg string) {
	c.errMu.Lock()
	c.lastErr = msg
	c.errMu.Unlock()
}

func envOr(k, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return fallback
}
