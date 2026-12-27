package pricing

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
)

const (
	FeedIDModelsDev  = "models_dev"
	FeedIDOpenRouter = "openrouter"
	syncLeaseKey     = "pricing_catalogue_sync"
	syncLeaseTTL     = 5 * time.Minute
)

var ErrSyncAlreadyRunning = errors.New("pricing sync already in progress")

type FeedStatusDTO struct {
	FeedID            string `json:"feed_id"`
	FeedURL           string `json:"feed_url"`
	Status            string `json:"status"`
	ETag              string `json:"etag,omitempty"`
	LastAttemptAtMs   *int64 `json:"last_attempt_at_ms"`
	LastSuccessAtMs   *int64 `json:"last_success_at_ms"`
	LastError         string `json:"last_error"`
	NextRunAtMs       *int64 `json:"next_run_at_ms"`
	ModelsParsed      int    `json:"models_parsed"`
	ModelsPublished   int    `json:"models_published"`
	ModelsQuarantined int    `json:"models_quarantined"`
}

type SyncChangeItem struct {
	ProviderID       string `json:"provider_id"`
	ModelID          string `json:"model_id"`
	Source           string `json:"source"`
	Action           string `json:"action"` // added | updated | quarantined | override_preserved
	OldInputMicros   *int64 `json:"old_input_micros,omitempty"`
	NewInputMicros   int64  `json:"new_input_micros"`
	OldOutputMicros  *int64 `json:"old_output_micros,omitempty"`
	NewOutputMicros  int64  `json:"new_output_micros"`
	ContextTier      int64  `json:"context_tier_min_tokens"`
	Detail           string `json:"detail,omitempty"`
}

type SyncRunDTO struct {
	ID               string           `json:"id"`
	TriggerKind      string           `json:"trigger_kind"`
	StartedAtMs      int64            `json:"started_at_ms"`
	CompletedAtMs    *int64           `json:"completed_at_ms"`
	Status           string           `json:"status"`
	PrimaryStatus    string           `json:"primary_status"`
	FallbackStatus   string           `json:"fallback_status"`
	AddedCount       int              `json:"added_count"`
	UpdatedCount     int              `json:"updated_count"`
	UnchangedCount   int              `json:"unchanged_count"`
	QuarantinedCount int              `json:"quarantined_count"`
	ErrorSummary     string           `json:"error_summary"`
	Changes          []SyncChangeItem `json:"changes"`
}

type SyncStatusResponse struct {
	OfflineMode         bool            `json:"offline_mode"`
	SyncIntervalHours   int             `json:"sync_interval_hours"`
	StaleAfterHours     int             `json:"stale_after_hours"`
	AliasTableVersion   string          `json:"alias_table_version"`
	SyncInProgress      bool            `json:"sync_in_progress"`
	Feeds               []FeedStatusDTO `json:"feeds"`
	LastRun             *SyncRunDTO     `json:"last_run"`
}

type Syncer struct {
	cfg        config.Config
	store      *db.Store
	httpClient *http.Client
	clock      func() time.Time
	holderID   string
	mu         sync.Mutex
	running    bool
}

func NewSyncer(cfg config.Config, store *db.Store, holderID string) *Syncer {
	timeout := cfg.PricingHTTPTimeout
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	if holderID == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		holderID = "syncer-" + hex.EncodeToString(b)
	}
	return &Syncer{
		cfg:   cfg,
		store: store,
		httpClient: &http.Client{
			Timeout: timeout,
		},
		clock:    func() time.Time { return time.Now().UTC() },
		holderID: holderID,
	}
}

func (s *Syncer) SetClock(fn func() time.Time) {
	if fn != nil {
		s.clock = fn
	}
}

func (s *Syncer) SetHTTPClient(c *http.Client) {
	if c != nil {
		s.httpClient = c
	}
}

func (s *Syncer) StaleAfterMs() int64 {
	d := s.cfg.PricingStaleAfter
	if d <= 0 {
		d = 48 * time.Hour
	}
	return d.Milliseconds()
}

// Start runs a nonblocking startup check when due and schedules periodic background syncs.
func (s *Syncer) Start(ctx context.Context) {
	if s.cfg.PricingSyncOffline {
		s.ensureFeedRows(ctx)
		return
	}
	s.ensureFeedRows(ctx)

	go func() {
		if s.isSyncDue(ctx) {
			if _, err := s.SyncNow(ctx, "startup"); err != nil && !errors.Is(err, ErrSyncAlreadyRunning) {
				log.Printf("pricing-sync: startup sync finished with warning: %v", err)
			}
		}

		interval := s.cfg.PricingSyncInterval
		if interval <= 0 {
			interval = 24 * time.Hour
		}
		for {
			wait := interval
			if s.cfg.PricingSyncJitter > 0 {
				if n, err := rand.Int(rand.Reader, big.NewInt(int64(s.cfg.PricingSyncJitter))); err == nil {
					wait += time.Duration(n.Int64())
				}
			}
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				if _, err := s.SyncNow(ctx, "scheduled"); err != nil && !errors.Is(err, ErrSyncAlreadyRunning) {
					log.Printf("pricing-sync: scheduled sync finished with warning: %v", err)
				}
			}
		}
	}()
}

func (s *Syncer) ensureFeedRows(ctx context.Context) {
	feeds := []struct {
		id, url string
	}{
		{FeedIDModelsDev, s.cfg.PricingPrimaryURL},
		{FeedIDOpenRouter, s.cfg.PricingFallbackURL},
	}
	for _, f := range feeds {
		q := `INSERT INTO pricing_feed_state(feed_id, feed_url, status) VALUES(?, ?, 'never_run')`
		if s.store.Driver == "sqlite" {
			q = strings.Replace(q, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
		} else {
			q += " ON CONFLICT DO NOTHING"
		}
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(q), f.id, f.url)
	}
}

func (s *Syncer) isSyncDue(ctx context.Context) bool {
	nowMs := s.clock().UnixMilli()
	var nextRun sql.NullInt64
	err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT next_run_at FROM pricing_feed_state WHERE feed_id = ?`), FeedIDModelsDev).Scan(&nextRun)
	if err != nil || !nextRun.Valid || nextRun.Int64 == 0 {
		return true
	}
	return nowMs >= nextRun.Int64
}

func (s *Syncer) acquireLease(ctx context.Context, nowMs int64) (bool, error) {
	expMs := nowMs + syncLeaseTTL.Milliseconds()
	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	var holder string
	var expires int64
	err = tx.QueryRowContext(ctx, s.store.Rebind(`SELECT holder_id, expires_at FROM pricing_sync_leases WHERE lease_key = ?`), syncLeaseKey).Scan(&holder, &expires)
	if err == nil {
		if holder != s.holderID && expires > nowMs {
			return false, nil
		}
		if _, err := tx.ExecContext(ctx, s.store.Rebind(`UPDATE pricing_sync_leases SET holder_id = ?, acquired_at = ?, expires_at = ? WHERE lease_key = ?`), s.holderID, nowMs, expMs, syncLeaseKey); err != nil {
			return false, err
		}
	} else if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.ExecContext(ctx, s.store.Rebind(`INSERT INTO pricing_sync_leases(lease_key, holder_id, acquired_at, expires_at) VALUES(?, ?, ?, ?)`), syncLeaseKey, s.holderID, nowMs, expMs); err != nil {
			return false, nil
		}
	} else {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Syncer) releaseLease(ctx context.Context) {
	_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`DELETE FROM pricing_sync_leases WHERE lease_key = ? AND holder_id = ?`), syncLeaseKey, s.holderID)
}

func (s *Syncer) SyncNow(ctx context.Context, triggerKind string) (*SyncRunDTO, error) {
	if s.cfg.PricingSyncOffline {
		return nil, fmt.Errorf("pricing sync is disabled (ANALYTICS_PRICING_OFFLINE=true)")
	}
	s.ensureFeedRows(ctx)

	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return nil, ErrSyncAlreadyRunning
	}
	s.running = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.running = false
		s.mu.Unlock()
	}()

	nowMs := s.clock().UnixMilli()
	acquired, err := s.acquireLease(ctx, nowMs)
	if err != nil {
		return nil, err
	}
	if !acquired {
		return nil, ErrSyncAlreadyRunning
	}
	defer s.releaseLease(context.Background())

	b := make([]byte, 6)
	_, _ = rand.Read(b)
	runID := fmt.Sprintf("psync-%d-%s", nowMs, hex.EncodeToString(b))
	interval := s.cfg.PricingSyncInterval
	if interval <= 0 {
		interval = 24 * time.Hour
	}
	nextRunMs := nowMs + interval.Milliseconds()

	run := &SyncRunDTO{
		ID:          runID,
		TriggerKind: triggerKind,
		StartedAtMs: nowMs,
		Status:      "running",
		Changes:     []SyncChangeItem{},
	}

	// Discover observed providers and unpriced (provider, model) pairs from local usage_events
	// (strictly local DB read; NEVER transmitted to external feeds!)
	discoveredProviders, discoveredUnpriced := s.discoverObservedModels(ctx)

	var errs []string

	// 1. Primary feed: models.dev
	primaryRes, primaryMeta, primaryStatus, primaryErr := s.fetchAndParsePrimary(ctx, nowMs, nextRunMs, discoveredProviders)
	run.PrimaryStatus = primaryStatus
	if primaryErr != nil {
		errs = append(errs, "primary(models.dev): "+primaryErr.Error())
	}

	// 2. Fallback feed: OpenRouter (bulk fetch at most once per run)
	fallbackRes, fallbackMeta, fallbackStatus, fallbackErr := s.fetchAndParseFallback(ctx, nowMs, nextRunMs, discoveredUnpriced)
	run.FallbackStatus = fallbackStatus
	if fallbackErr != nil {
		errs = append(errs, "fallback(openrouter): "+fallbackErr.Error())
	}

	// F06: Publish staged quotes AND feed metadata (ETag, last_success_at) ATOMICALLY in the same SQL transaction!
	if primaryRes != nil && primaryMeta != nil {
		if pubErr := s.publishStagedQuotes(ctx, primaryRes, primaryMeta, nowMs, run); pubErr != nil {
			primaryStatus = "error"
			run.PrimaryStatus = "error"
			errs = append(errs, "publish primary: "+pubErr.Error())
			s.updateFeedState(ctx, FeedIDModelsDev, primaryMeta.feedURL, "error", "", "", "publish failed: "+pubErr.Error(), "", nowMs, nil, nextRunMs, 0, primaryMeta.prevPublished, primaryRes.QuarantinedCount)
		}
	} else if primaryStatus == "not_modified" && primaryMeta != nil {
		if nmErr := s.commitNotModified(ctx, primaryMeta, "pricing_source = 'models_dev'", nowMs); nmErr != nil {
			primaryStatus = "error"
			run.PrimaryStatus = "error"
			errs = append(errs, "commit primary 304: "+nmErr.Error())
		}
	}

	if fallbackRes != nil && fallbackMeta != nil {
		if pubErr := s.publishStagedQuotes(ctx, fallbackRes, fallbackMeta, nowMs, run); pubErr != nil {
			fallbackStatus = "error"
			run.FallbackStatus = "error"
			errs = append(errs, "publish fallback: "+pubErr.Error())
			s.updateFeedState(ctx, FeedIDOpenRouter, fallbackMeta.feedURL, "error", "", "", "publish failed: "+pubErr.Error(), "", nowMs, nil, nextRunMs, 0, fallbackMeta.prevPublished, fallbackRes.QuarantinedCount)
		}
	} else if fallbackStatus == "not_modified" && fallbackMeta != nil {
		if nmErr := s.commitNotModified(ctx, fallbackMeta, "pricing_source IN ('openrouter_estimate','openrouter_catalog')", nowMs); nmErr != nil {
			fallbackStatus = "error"
			run.FallbackStatus = "error"
			errs = append(errs, "commit fallback 304: "+nmErr.Error())
		}
	}

	completedAt := s.clock().UnixMilli()
	run.CompletedAtMs = &completedAt
	run.ErrorSummary = strings.Join(errs, "; ")

	switch {
	case (primaryStatus == "ok" || primaryStatus == "not_modified") && (fallbackStatus == "ok" || fallbackStatus == "not_modified"):
		run.Status = "success"
	case (primaryStatus == "ok" || primaryStatus == "not_modified") || (fallbackStatus == "ok" || fallbackStatus == "not_modified"):
		run.Status = "partial"
	default:
		run.Status = "failed"
	}

	changesJSON, _ := json.Marshal(run.Changes)
	_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO pricing_sync_runs(id, trigger_kind, started_at, completed_at, status, primary_status, fallback_status, added_count, updated_count, unchanged_count, quarantined_count, error_summary, changes_json)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`), run.ID, run.TriggerKind, run.StartedAtMs, completedAt, run.Status, run.PrimaryStatus, run.FallbackStatus,
		run.AddedCount, run.UpdatedCount, run.UnchangedCount, run.QuarantinedCount, run.ErrorSummary, string(changesJSON))

	return run, nil
}

func (s *Syncer) discoverObservedModels(ctx context.Context) (map[string]string, map[string]struct{}) {
	provs := map[string]string{}
	unpriced := map[string]struct{}{}
	rows, err := s.store.SQL.QueryContext(ctx, `SELECT DISTINCT provider_id, executed_model, pricing_status FROM usage_events`)
	if err != nil {
		return provs, unpriced
	}
	defer rows.Close()
	for rows.Next() {
		var p, m, st string
		if err := rows.Scan(&p, &m, &st); err == nil {
			lp := strings.ToLower(strings.TrimSpace(p))
			if lp != "" {
				provs[lp] = lp
				if st == "unpriced_model" || st == "partial_unsupported" {
					unpriced[lp+"\x00"+strings.ToLower(strings.TrimSpace(m))] = struct{}{}
				}
			}
		}
	}
	return provs, unpriced
}

func (s *Syncer) getFeedMeta(ctx context.Context, feedID string) (etag, lastMod string, prevPublished int) {
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT etag, last_modified, models_published FROM pricing_feed_state WHERE feed_id = ?`), feedID).Scan(&etag, &lastMod, &prevPublished)
	return
}

func (s *Syncer) updateFeedState(ctx context.Context, feedID, feedURL, status, etag, lastMod, lastErr, digest string, attemptMs int64, successMs *int64, nextRunMs int64, parsed, published, quarantined int) {
	if successMs != nil {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			UPDATE pricing_feed_state
			SET feed_url = ?, status = ?, etag = ?, last_modified = ?, last_attempt_at = ?, last_success_at = ?,
			    last_error = ?, next_run_at = ?, models_parsed = ?, models_published = ?, models_quarantined = ?, last_digest = ?
			WHERE feed_id = ?
		`), feedURL, status, etag, lastMod, attemptMs, *successMs, lastErr, nextRunMs, parsed, published, quarantined, digest, feedID)
	} else {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			UPDATE pricing_feed_state
			SET feed_url = ?, status = ?, last_attempt_at = ?, last_error = ?, next_run_at = ?, models_quarantined = ?
			WHERE feed_id = ?
		`), feedURL, status, attemptMs, lastErr, nextRunMs, quarantined, feedID)
	}
}

func (s *Syncer) fetchBounded(ctx context.Context, url, etag, lastMod, bearerKey string) (body []byte, respETag, respLastMod string, notModified bool, err error) {
	maxBytes := s.cfg.PricingMaxResponseBytes
	if maxBytes <= 0 {
		maxBytes = 25 << 20
	}
	const maxAttempts = 3
	for attempt := 0; attempt < maxAttempts; attempt++ {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if rErr != nil {
			return nil, "", "", false, rErr
		}
		// Strictly anonymous catalogue fetch: zero provider keys, management keys, prompts, or user inventories!
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "CLIProxyAPI-FinOps-PricingSync/1.0")
		if etag != "" {
			req.Header.Set("If-None-Match", etag)
		}
		if lastMod != "" {
			req.Header.Set("If-Modified-Since", lastMod)
		}
		if bearerKey != "" {
			req.Header.Set("Authorization", "Bearer "+bearerKey)
		}

		resp, doErr := s.httpClient.Do(req)
		if doErr != nil {
			err = doErr
			if attempt+1 < maxAttempts {
				if waitErr := sleepCtx(ctx, time.Duration(200*(1<<attempt))*time.Millisecond); waitErr != nil {
					return nil, "", "", false, waitErr
				}
				continue
			}
			return nil, "", "", false, err
		}

		respETag = strings.TrimSpace(resp.Header.Get("ETag"))
		respLastMod = strings.TrimSpace(resp.Header.Get("Last-Modified"))

		if resp.StatusCode == http.StatusNotModified {
			_ = resp.Body.Close()
			return nil, respETag, respLastMod, true, nil
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
			retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"))
			_ = resp.Body.Close()
			err = fmt.Errorf("HTTP %d", resp.StatusCode)
			if attempt+1 < maxAttempts {
				wait := retryAfter
				if wait <= 0 {
					wait = time.Duration(250*(1<<attempt)) * time.Millisecond
				}
				if wait > 5*time.Second {
					wait = 5 * time.Second
				}
				if waitErr := sleepCtx(ctx, wait); waitErr != nil {
					return nil, "", "", false, waitErr
				}
				continue
			}
			return nil, "", "", false, err
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			_ = resp.Body.Close()
			return nil, "", "", false, fmt.Errorf("authentication required (HTTP %d); configure ANALYTICS_OPENROUTER_API_KEY", resp.StatusCode)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			return nil, "", "", false, fmt.Errorf("unexpected HTTP %d", resp.StatusCode)
		}

		limited := io.LimitReader(resp.Body, maxBytes+1)
		data, readErr := io.ReadAll(limited)
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, "", "", false, readErr
		}
		if int64(len(data)) > maxBytes {
			return nil, "", "", false, fmt.Errorf("response exceeded max allowed size (%d bytes)", maxBytes)
		}
		return data, respETag, respLastMod, false, nil
	}
	return nil, "", "", false, err
}

func parseRetryAfter(h string) time.Duration {
	h = strings.TrimSpace(h)
	if h == "" {
		return 0
	}
	if secs, err := strconv.Atoi(h); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(h); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

type stagedFeedMeta struct {
	feedID        string
	feedURL       string
	etag          string
	lastMod       string
	digest        string
	parsedCount   int
	pubCount      int
	prevPublished int
	quarantined   int
	nextRunMs     int64
}

func (s *Syncer) updateFeedStateTx(ctx context.Context, tx *sql.Tx, meta *stagedFeedMeta, nowMs int64) error {
	_, err := tx.ExecContext(ctx, s.store.Rebind(`
		UPDATE pricing_feed_state
		SET feed_url = ?, status = 'ok', etag = ?, last_modified = ?, last_attempt_at = ?, last_success_at = ?,
		    last_error = '', next_run_at = ?, models_parsed = ?, models_published = ?, models_quarantined = ?, last_digest = ?
		WHERE feed_id = ?
	`), meta.feedURL, meta.etag, meta.lastMod, nowMs, nowMs, meta.nextRunMs, meta.parsedCount, meta.pubCount, meta.quarantined, meta.digest, meta.feedID)
	return err
}

func (s *Syncer) commitNotModified(ctx context.Context, meta *stagedFeedMeta, whereSourceSQL string, nowMs int64) error {
	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, s.store.Rebind(
		`UPDATE pricing_schedules SET validated_at = ? WHERE `+whereSourceSQL+` AND effective_to IS NULL AND status = 'active'`,
	), nowMs); err != nil {
		return err
	}
	if err := s.updateFeedStateTx(ctx, tx, meta, nowMs); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Syncer) fetchAndParsePrimary(ctx context.Context, nowMs, nextRunMs int64, discoveredProviders map[string]string) (*ParseFeedResult, *stagedFeedMeta, string, error) {
	url := strings.TrimSpace(s.cfg.PricingPrimaryURL)
	if url == "" {
		return nil, nil, "skipped", nil
	}
	etag, lastMod, prevPub := s.getFeedMeta(ctx, FeedIDModelsDev)
	body, newETag, newLM, notMod, err := s.fetchBounded(ctx, url, etag, lastMod, "")
	if err != nil {
		s.updateFeedState(ctx, FeedIDModelsDev, url, "error", etag, lastMod, err.Error(), "", nowMs, nil, nextRunMs, 0, prevPub, 0)
		return nil, nil, "error", err
	}
	if notMod {
		if newETag == "" {
			newETag = etag
		}
		if newLM == "" {
			newLM = lastMod
		}
		meta := &stagedFeedMeta{
			feedID: FeedIDModelsDev, feedURL: url, etag: newETag, lastMod: newLM,
			parsedCount: prevPub, pubCount: prevPub, prevPublished: prevPub, nextRunMs: nextRunMs,
		}
		return nil, meta, "not_modified", nil
	}
	parsed, pErr := ParseModelsDev(body, discoveredProviders)
	if pErr != nil {
		s.updateFeedState(ctx, FeedIDModelsDev, url, "quarantined", etag, lastMod, pErr.Error(), "", nowMs, nil, nextRunMs, 0, prevPub, 1)
		return nil, nil, "quarantined", pErr
	}
	// Implausible truncation guard: if a healthy catalogue previously had >= 4 published quotes
	// and the new payload drops by > 50% (or to 0), quarantine instead of replacing healthy prices!
	if len(parsed.Quotes) == 0 || (prevPub >= 4 && len(parsed.Quotes)*2 < prevPub) {
		msg := fmt.Sprintf("quarantined implausibly truncated models.dev payload (%d quotes vs %d previously published)", len(parsed.Quotes), prevPub)
		s.updateFeedState(ctx, FeedIDModelsDev, url, "quarantined", etag, lastMod, msg, "", nowMs, nil, nextRunMs, parsed.RawModelCount, prevPub, len(parsed.Quotes)+1)
		return nil, nil, "quarantined", errors.New(msg)
	}
	sum := sha256.Sum256(body)
	// F06: Defer committing ETag & last_success_at until publishStagedQuotes commits in the same transaction!
	meta := &stagedFeedMeta{
		feedID: FeedIDModelsDev, feedURL: url, etag: newETag, lastMod: newLM,
		digest: hex.EncodeToString(sum[:16]), parsedCount: parsed.RawModelCount,
		pubCount: len(parsed.Quotes), prevPublished: prevPub, quarantined: parsed.QuarantinedCount, nextRunMs: nextRunMs,
	}
	return parsed, meta, "ok", nil
}

func (s *Syncer) fetchAndParseFallback(ctx context.Context, nowMs, nextRunMs int64, discoveredUnpriced map[string]struct{}) (*ParseFeedResult, *stagedFeedMeta, string, error) {
	url := strings.TrimSpace(s.cfg.PricingFallbackURL)
	if url == "" {
		return nil, nil, "skipped", nil
	}
	etag, lastMod, prevPub := s.getFeedMeta(ctx, FeedIDOpenRouter)
	body, newETag, newLM, notMod, err := s.fetchBounded(ctx, url, etag, lastMod, s.cfg.PricingFallbackAPIKey)
	if err != nil {
		s.updateFeedState(ctx, FeedIDOpenRouter, url, "error", etag, lastMod, err.Error(), "", nowMs, nil, nextRunMs, 0, prevPub, 0)
		return nil, nil, "error", err
	}
	if notMod {
		if newETag == "" {
			newETag = etag
		}
		if newLM == "" {
			newLM = lastMod
		}
		meta := &stagedFeedMeta{
			feedID: FeedIDOpenRouter, feedURL: url, etag: newETag, lastMod: newLM,
			parsedCount: prevPub, pubCount: prevPub, prevPublished: prevPub, nextRunMs: nextRunMs,
		}
		return nil, meta, "not_modified", nil
	}
	parsed, pErr := ParseOpenRouter(body, discoveredUnpriced)
	if pErr != nil {
		s.updateFeedState(ctx, FeedIDOpenRouter, url, "quarantined", etag, lastMod, pErr.Error(), "", nowMs, nil, nextRunMs, 0, prevPub, 1)
		return nil, nil, "quarantined", pErr
	}
	if len(parsed.Quotes) == 0 || (prevPub >= 4 && len(parsed.Quotes)*2 < prevPub) {
		msg := fmt.Sprintf("quarantined implausibly truncated openrouter payload (%d quotes vs %d previously published)", len(parsed.Quotes), prevPub)
		s.updateFeedState(ctx, FeedIDOpenRouter, url, "quarantined", etag, lastMod, msg, "", nowMs, nil, nextRunMs, parsed.RawModelCount, prevPub, len(parsed.Quotes)+1)
		return nil, nil, "quarantined", errors.New(msg)
	}
	sum := sha256.Sum256(body)
	meta := &stagedFeedMeta{
		feedID: FeedIDOpenRouter, feedURL: url, etag: newETag, lastMod: newLM,
		digest: hex.EncodeToString(sum[:16]), parsedCount: parsed.RawModelCount,
		pubCount: len(parsed.Quotes), prevPublished: prevPub, quarantined: parsed.QuarantinedCount, nextRunMs: nextRunMs,
	}
	return parsed, meta, "ok", nil
}

func (s *Syncer) publishStagedQuotes(ctx context.Context, parsed *ParseFeedResult, meta *stagedFeedMeta, nowMs int64, run *SyncRunDTO) error {
	run.QuarantinedCount += parsed.QuarantinedCount

	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	// Ensure any local provider referenced by staged quotes exists in providers table
	seenProvs := map[string]bool{}
	for _, q := range parsed.Quotes {
		if !seenProvs[q.LocalProviderID] {
			seenProvs[q.LocalProviderID] = true
			insP := `INSERT INTO providers(id, display_name, token_semantics, billing_model, created_at) VALUES(?, ?, 'subset', 'payg', ?)`
			if s.store.Driver == "sqlite" {
				insP = strings.Replace(insP, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
			} else {
				insP += " ON CONFLICT DO NOTHING"
			}
			_, _ = tx.ExecContext(ctx, s.store.Rebind(insP), q.LocalProviderID, q.LocalProviderID, nowMs)
		}
	}

	for _, q := range parsed.Quotes {
		// Check if a manual override is currently active for this (provider, model, tier, context)
		var overrideCount int
		_ = tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT COUNT(*) FROM pricing_schedules
			WHERE provider_id = ? AND model_id = ? AND service_tier = ? AND context_tier_min_tokens = ?
			  AND pricing_source = 'custom_override'
			  AND effective_from <= ? AND (effective_to IS NULL OR effective_to > ?)
		`), q.LocalProviderID, q.LocalModelID, q.ServiceTier, q.ContextTierMinTokens, nowMs, nowMs).Scan(&overrideCount)

		// Find currently active version for THIS exact (provider, model, tier, context, pricing_source)
		var existingID, existingDigest string
		var existingVer int
		var existingIn, existingOut int64
		err := tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT id, content_digest, version, input_micros_per_1m, output_micros_per_1m
			FROM pricing_schedules
			WHERE provider_id = ? AND model_id = ? AND service_tier = ? AND context_tier_min_tokens = ?
			  AND pricing_source = ? AND effective_to IS NULL
			ORDER BY version DESC LIMIT 1
		`), q.LocalProviderID, q.LocalModelID, q.ServiceTier, q.ContextTierMinTokens, q.PricingSource).Scan(&existingID, &existingDigest, &existingVer, &existingIn, &existingOut)

		if err == nil {
			if existingDigest == q.ContentDigest {
				// Exact same quote: refresh validated_at without duplicating rows!
				if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
					UPDATE pricing_schedules SET validated_at = ? WHERE id = ?
				`), nowMs, existingID); uErr != nil {
					return uErr
				}
				run.UnchangedCount++
				continue
			}

			// Price changed: close previous version with half-open effective_to = nowMs and insert version+1
			if _, cErr := tx.ExecContext(ctx, s.store.Rebind(`
				UPDATE pricing_schedules SET effective_to = ?, status = 'superseded' WHERE id = ?
			`), nowMs, existingID); cErr != nil {
				return cErr
			}
			newVer := existingVer + 1
			if err := insertVersionedSchedule(ctx, s.store, tx, q, newVer, nowMs); err != nil {
				return err
			}
			run.UpdatedCount++
			if len(run.Changes) < 100 {
				action := "updated"
				detail := ""
				if overrideCount > 0 {
					action = "override_preserved"
					detail = "External rate changed; active manual override preserved"
				}
				oi, oo := existingIn, existingOut
				run.Changes = append(run.Changes, SyncChangeItem{
					ProviderID:      q.LocalProviderID,
					ModelID:         q.LocalModelID,
					Source:          q.PricingSource,
					Action:          action,
					OldInputMicros:  &oi,
					NewInputMicros:  q.InputMicrosPer1M,
					OldOutputMicros: &oo,
					NewOutputMicros: q.OutputMicrosPer1M,
					ContextTier:     q.ContextTierMinTokens,
					Detail:          detail,
				})
			}
			continue
		}

		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		// First observation of this (provider, model, tier, context, source) -> version 1 at observation time!
		if err := insertVersionedSchedule(ctx, s.store, tx, q, 1, nowMs); err != nil {
			return err
		}
		run.AddedCount++
		if len(run.Changes) < 100 {
			action := "added"
			detail := ""
			if overrideCount > 0 {
				action = "override_preserved"
				detail = "External quote recorded; active manual override preserved"
			}
			run.Changes = append(run.Changes, SyncChangeItem{
				ProviderID:      q.LocalProviderID,
				ModelID:         q.LocalModelID,
				Source:          q.PricingSource,
				Action:          action,
				NewInputMicros:  q.InputMicrosPer1M,
				NewOutputMicros: q.OutputMicrosPer1M,
				ContextTier:     q.ContextTierMinTokens,
				Detail:          detail,
			})
		}
	}

	// F06: Commit feed metadata (ETag, last_success_at, counts) atomically in the SAME transaction as quotes!
	if meta != nil {
		if mErr := s.updateFeedStateTx(ctx, tx, meta, nowMs); mErr != nil {
			return mErr
		}
	}

	return tx.Commit()
}

func insertVersionedSchedule(ctx context.Context, store *db.Store, tx *sql.Tx, q StagedQuote, version int, nowMs int64) error {
	unsupJSON, _ := json.Marshal(q.UnsupportedDimensions)
	if len(q.UnsupportedDimensions) == 0 {
		unsupJSON = []byte("[]")
	}
	crInt := 0
	if q.CacheReadSupported {
		crInt = 1
	}
	cw5Int := 0
	if q.CacheWrite5mSupported {
		cw5Int = 1
	}
	cw1Int := 0
	if q.CacheWrite1hSupported {
		cw1Int = 1
	}
	schedID := fmt.Sprintf("prc-%s-%s-%s-ctx%d-v%d",
		sanitizeIDPart(q.PricingSource),
		sanitizeIDPart(q.LocalProviderID),
		sanitizeIDPart(q.LocalModelID),
		q.ContextTierMinTokens,
		version,
	)
	_, err := tx.ExecContext(ctx, store.Rebind(`
		INSERT INTO pricing_schedules(
			id, provider_id, model_id, source_provider_id, source_model_id, match_reason, unit,
			service_tier, context_tier_min_tokens, currency,
			input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
			cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
			effective_from, effective_to, pricing_source, version, content_digest,
			observed_at, validated_at, is_legacy_baseline,
			cache_read_supported, cache_write_5m_supported, cache_write_1h_supported, reasoning_rate_mode,
			unsupported_dimensions_json, status, notes
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
	`), schedID, q.LocalProviderID, q.LocalModelID, q.SourceProviderID, q.SourceModelID, q.MatchReason, q.Unit,
		q.ServiceTier, q.ContextTierMinTokens, q.Currency,
		q.InputMicrosPer1M, q.OutputMicrosPer1M, q.CacheReadMicrosPer1M,
		q.CacheWrite5mMicrosPer1M, q.CacheWrite1hMicrosPer1M, q.ReasoningMicrosPer1M,
		nowMs, q.PricingSource, version, q.ContentDigest,
		nowMs, nowMs,
		crInt, cw5Int, cw1Int, q.ReasoningRateMode,
		string(unsupJSON), q.Status, q.Notes)
	return err
}

func sanitizeIDPart(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := b.String()
	if len(out) > 48 {
		sum := sha256.Sum256([]byte(s))
		return out[:32] + "-" + hex.EncodeToString(sum[:6])
	}
	return out
}

func (s *Syncer) GetStatus(ctx context.Context) SyncStatusResponse {
	s.ensureFeedRows(ctx)
	s.mu.Lock()
	inProg := s.running
	s.mu.Unlock()

	feeds := []FeedStatusDTO{}
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT feed_id, feed_url, status, etag, last_attempt_at, last_success_at, last_error, next_run_at,
		       models_parsed, models_published, models_quarantined
		FROM pricing_feed_state ORDER BY feed_id ASC
	`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var f FeedStatusDTO
			var att, suc, nxt sql.NullInt64
			if rows.Scan(&f.FeedID, &f.FeedURL, &f.Status, &f.ETag, &att, &suc, &f.LastError, &nxt,
				&f.ModelsParsed, &f.ModelsPublished, &f.ModelsQuarantined) == nil {
				if att.Valid {
					v := att.Int64
					f.LastAttemptAtMs = &v
				}
				if suc.Valid {
					v := suc.Int64
					f.LastSuccessAtMs = &v
				}
				if nxt.Valid {
					v := nxt.Int64
					f.NextRunAtMs = &v
				}
				feeds = append(feeds, f)
			}
		}
	}

	runs := s.ListRuns(ctx, 1)
	var lastRun *SyncRunDTO
	if len(runs) > 0 {
		r := runs[0]
		lastRun = &r
	}
	intHrs := int(s.cfg.PricingSyncInterval / time.Hour)
	if intHrs <= 0 {
		intHrs = 24
	}
	staleHrs := int(s.cfg.PricingStaleAfter / time.Hour)
	if staleHrs <= 0 {
		staleHrs = 48
	}
	return SyncStatusResponse{
		OfflineMode:       s.cfg.PricingSyncOffline,
		SyncIntervalHours: intHrs,
		StaleAfterHours:   staleHrs,
		AliasTableVersion: AliasTableVersion,
		SyncInProgress:    inProg,
		Feeds:             feeds,
		LastRun:           lastRun,
	}
}

func (s *Syncer) ListRuns(ctx context.Context, limit int) []SyncRunDTO {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT id, trigger_kind, started_at, completed_at, status, primary_status, fallback_status,
		       added_count, updated_count, unchanged_count, quarantined_count, error_summary, changes_json
		FROM pricing_sync_runs ORDER BY started_at DESC LIMIT ?
	`), limit)
	out := []SyncRunDTO{}
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var r SyncRunDTO
		var comp sql.NullInt64
		var changesJSON string
		if rows.Scan(&r.ID, &r.TriggerKind, &r.StartedAtMs, &comp, &r.Status, &r.PrimaryStatus, &r.FallbackStatus,
			&r.AddedCount, &r.UpdatedCount, &r.UnchangedCount, &r.QuarantinedCount, &r.ErrorSummary, &changesJSON) == nil {
			if comp.Valid {
				v := comp.Int64
				r.CompletedAtMs = &v
			}
			_ = json.Unmarshal([]byte(changesJSON), &r.Changes)
			if r.Changes == nil {
				r.Changes = []SyncChangeItem{}
			}
			out = append(out, r)
		}
	}
	return out
}
