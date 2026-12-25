package collector

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

// IngestFunc delivers normalized events from the optional queue collector directly into the analytics store.
type IngestFunc func(ctx context.Context, source string, events []QueueUsageRecord) (accepted int, dedup int, err error)

type QueueUsageRecord struct {
	RequestID       string
	Provider        string
	Model           string
	Alias           string
	ClientKeyHash   string
	AuthID          string
	AuthIndex       string
	RequestedAtMs   int64
	LatencyMs       int64
	Failed          bool
	HTTPStatus      int
	InputTokens     int64
	OutputTokens    int64
	ReasoningTokens int64
	CachedTokens    int64
	TotalTokens     int64
}

// QueueCollector implements Component D (optional HTTP or Redis-RESP queue collector).
// Always enforces a single-consumer advisory lease in collector_leases so two instances
// never destructively pop from the same upstream CLIProxyAPI queue simultaneously.
type QueueCollector struct {
	cfg        config.Config
	store      *db.Store
	holderID   string
	ingest     IngestFunc
	httpClient *http.Client
	accepted   int64
}

func NewQueueCollector(cfg config.Config, store *db.Store, holderID string, ingest IngestFunc) *QueueCollector {
	return &QueueCollector{
		cfg:        cfg,
		store:      store,
		holderID:   holderID,
		ingest:     ingest,
		httpClient: &http.Client{Timeout: 8 * time.Second},
	}
}

func (c *QueueCollector) AcquireOrRenewLease(ctx context.Context, ttl time.Duration) (bool, error) {
	now := time.Now().UnixMilli()
	exp := now + ttl.Milliseconds()

	// Ensure proxy_instance row exists
	_, _ = c.store.SQL.ExecContext(ctx, c.store.Rebind(`
		INSERT INTO proxy_instances(id, display_name, management_base_url, collection_mode, first_seen_at, last_seen_at)
		VALUES(?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at
	`), c.cfg.ProxyInstanceID, c.cfg.ProxyInstanceID, c.cfg.ProxyBaseURL, "queue_"+c.cfg.QueueCollectorMode, now, now)

	// Atomic conditional UPSERT prevents multi-node TOCTOU double-pop races across both SQLite & PostgreSQL
	res, err := c.store.SQL.ExecContext(ctx, c.store.Rebind(`
		INSERT INTO collector_leases(proxy_instance_id, holder_id, acquired_at, expires_at)
		VALUES(?, ?, ?, ?)
		ON CONFLICT(proxy_instance_id) DO UPDATE SET
			holder_id = excluded.holder_id,
			acquired_at = excluded.acquired_at,
			expires_at = excluded.expires_at
		WHERE collector_leases.holder_id = excluded.holder_id
		   OR collector_leases.expires_at <= excluded.acquired_at
	`), c.cfg.ProxyInstanceID, c.holderID, now, exp)
	if err != nil {
		return false, err
	}
	affected, _ := res.RowsAffected()
	return affected == 1, nil
}

func (c *QueueCollector) Run(ctx context.Context) {
	ticker := time.NewTicker(c.cfg.QueuePollInterval)
	defer ticker.Stop()
	lastHB := time.Time{}
	log.Printf("queue-collector: started mode=%s instance=%s (note: queue telemetry is non-lossless)", c.cfg.QueueCollectorMode, c.cfg.ProxyInstanceID)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			ok, err := c.AcquireOrRenewLease(ctx, 30*time.Second)
			if err != nil || !ok {
				if err != nil {
					log.Printf("queue-collector: lease error: %v", err)
				}
				continue
			}
			var records []QueueUsageRecord
			var source string
			if c.cfg.QueueCollectorMode == "resp" {
				source = "queue_resp"
				records, err = c.popRESP(ctx, 64)
			} else {
				source = "queue_http"
				records, err = c.popHTTP(ctx, 64)
			}
			status := "healthy"
			lastErr := ""
			if err != nil {
				status = "degraded"
				lastErr = err.Error()
			} else if len(records) > 0 {
				acc, _, ingErr := c.ingest(ctx, source, records)
				if ingErr != nil {
					status = "error"
					lastErr = ingErr.Error()
				} else {
					c.accepted += int64(acc)
				}
			}
			// Throttle heartbeat writes to every 15s (avoid unbounded 2s DB churn)
			if time.Since(lastHB) >= 15*time.Second || status != "healthy" {
				c.recordHeartbeat(ctx, source, status, lastErr)
				lastHB = time.Now()
			}
		}
	}
}

func (c *QueueCollector) recordHeartbeat(ctx context.Context, source, status, lastErr string) {
	now := time.Now().UnixMilli()
	_, _ = c.store.SQL.ExecContext(ctx, c.store.Rebind(`
		INSERT INTO collector_heartbeats(proxy_instance_id, collector_kind, collector_version, reported_at, status, buffer_depth, spool_bytes, events_accepted, events_dropped, last_error, lossless_guarantee)
		VALUES(?, ?, 'analytics-queue-1.0.0', ?, ?, 0, 0, ?, 0, ?, 0)
	`), c.cfg.ProxyInstanceID, source, now, status, c.accepted, lastErr)
}

func (c *QueueCollector) popHTTP(ctx context.Context, limit int) ([]QueueUsageRecord, error) {
	if c.cfg.ProxyBaseURL == "" {
		return nil, fmt.Errorf("PROXY_BASE_URL not configured")
	}
	paths := []string{
		fmt.Sprintf("/v8/management/observability/usage/queue?limit=%d", limit),
		fmt.Sprintf("/v0/management/observability/usage/queue?limit=%d", limit),
	}
	var lastErr error
	for _, p := range paths {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.cfg.ProxyBaseURL+p, nil)
		if err != nil {
			return nil, err
		}
		if c.cfg.ProxyMgmtKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.cfg.ProxyMgmtKey)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			lastErr = fmt.Errorf("endpoint %s returned 404", p)
			continue
		}
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("queue HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		}
		return c.parseQueueJSON(body)
	}
	return nil, lastErr
}

// popRESP speaks minimal Redis RESP2 (AUTH + LPOP usage) to CLIProxyAPI's built-in RESP queue.
func (c *QueueCollector) popRESP(ctx context.Context, maxItems int) ([]QueueUsageRecord, error) {
	if c.cfg.ProxyRESPAddr == "" {
		return nil, fmt.Errorf("PROXY_RESP_ADDR not configured")
	}
	var d net.Dialer
	d.Timeout = 5 * time.Second
	conn, err := d.DialContext(ctx, "tcp", c.cfg.ProxyRESPAddr)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(6 * time.Second))

	rw := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
	if c.cfg.ProxyRESPPassword != "" {
		if _, err := respCmd(rw, "AUTH", c.cfg.ProxyRESPPassword); err != nil {
			return nil, fmt.Errorf("resp auth: %w", err)
		}
	}
	var out []QueueUsageRecord
	for i := 0; i < maxItems; i++ {
		val, err := respCmd(rw, "LPOP", "usage")
		if err != nil || val == "" {
			break
		}
		recs, parseErr := c.parseQueueJSON([]byte(val))
		if parseErr == nil {
			out = append(out, recs...)
		}
	}
	return out, nil
}

func respCmd(rw *bufio.ReadWriter, args ...string) (string, error) {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("*%d\r\n", len(args)))
	for _, a := range args {
		b.WriteString(fmt.Sprintf("$%d\r\n%s\r\n", len(a), a))
	}
	if _, err := rw.WriteString(b.String()); err != nil {
		return "", err
	}
	if err := rw.Flush(); err != nil {
		return "", err
	}
	line, err := rw.ReadString('\n')
	if err != nil {
		return "", err
	}
	line = strings.TrimRight(line, "\r\n")
	if len(line) == 0 {
		return "", fmt.Errorf("empty RESP line")
	}
	switch line[0] {
	case '+':
		return line[1:], nil
	case '-':
		return "", fmt.Errorf("RESP error: %s", line[1:])
	case '$':
		n, err := strconv.Atoi(line[1:])
		if err != nil {
			return "", err
		}
		if n < 0 {
			return "", nil // nil bulk string (empty queue)
		}
		if n > 4<<20 {
			return "", fmt.Errorf("RESP bulk string exceeds 4 MiB safety cap (%d bytes)", n)
		}
		buf := make([]byte, n+2)
		if _, err := io.ReadFull(rw, buf); err != nil {
			return "", err
		}
		return string(buf[:n]), nil
	default:
		return line, nil
	}
}

func (c *QueueCollector) parseQueueJSON(raw []byte) ([]QueueUsageRecord, error) {
	raw = []byte(strings.TrimSpace(string(raw)))
	if len(raw) == 0 {
		return nil, nil
	}
	type rawItem struct {
		RequestID       string `json:"request_id"`
		ID              string `json:"id"`
		Provider        string `json:"provider"`
		Model           string `json:"model"`
		Alias           string `json:"alias"`
		APIKey          string `json:"api_key"`
		AuthID          string `json:"auth_id"`
		AuthIndex       string `json:"auth_index"`
		TimestampMs     int64  `json:"timestamp_ms"`
		LatencyMs       int64  `json:"latency_ms"`
		Failed          bool   `json:"failed"`
		StatusCode      int    `json:"status_code"`
		InputTokens     int64  `json:"input_tokens"`
		OutputTokens    int64  `json:"output_tokens"`
		ReasoningTokens int64  `json:"reasoning_tokens"`
		CachedTokens    int64  `json:"cached_tokens"`
		TotalTokens     int64  `json:"total_tokens"`
	}
	var items []rawItem
	if raw[0] == '[' {
		if err := json.Unmarshal(raw, &items); err != nil {
			return nil, err
		}
	} else {
		var envelope struct {
			Items []rawItem `json:"items"`
			Queue []rawItem `json:"queue"`
		}
		if err := json.Unmarshal(raw, &envelope); err == nil && (len(envelope.Items) > 0 || len(envelope.Queue) > 0) {
			items = append(items, envelope.Items...)
			items = append(items, envelope.Queue...)
		} else {
			var single rawItem
			if err := json.Unmarshal(raw, &single); err != nil {
				return nil, err
			}
			items = []rawItem{single}
		}
	}
	out := make([]QueueUsageRecord, 0, len(items))
	now := time.Now().UnixMilli()
	for idx, it := range items {
		reqID := it.RequestID
		if reqID == "" {
			reqID = it.ID
		}
		if reqID == "" {
			reqID = fmt.Sprintf("queue-%d-%d", now, idx)
		}
		ts := it.TimestampMs
		if ts == 0 {
			ts = now
		}
		out = append(out, QueueUsageRecord{
			RequestID:       reqID,
			Provider:        it.Provider,
			Model:           it.Model,
			Alias:           it.Alias,
			ClientKeyHash:   engine.HMACKeyHash(c.cfg.HMACSalt, it.APIKey), // Hash immediately; raw key discarded!
			AuthID:          it.AuthID,
			AuthIndex:       it.AuthIndex,
			RequestedAtMs:   ts,
			LatencyMs:       it.LatencyMs,
			Failed:          it.Failed,
			HTTPStatus:      it.StatusCode,
			InputTokens:     it.InputTokens,
			OutputTokens:    it.OutputTokens,
			ReasoningTokens: it.ReasoningTokens,
			CachedTokens:    it.CachedTokens,
			TotalTokens:     it.TotalTokens,
		})
	}
	return out, nil
}
