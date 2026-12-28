package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/collector"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
	"github.com/cliproxyapi-finops/analytics/internal/pricing"
)

const (
	ServiceVersion = "1.0.0"
	maxSSEClients  = 100
	maxSSETickets  = 1024
	sseTicketTTL   = 30 * time.Second
	hourMs         = int64(3600 * 1000)
)

type Server struct {
	cfg           config.Config
	store         *db.Store
	mux           *http.ServeMux
	shutdownCh    chan struct{}
	pricingSyncer *pricing.Syncer
	clock         func() time.Time

	rollupMu sync.Mutex

	sseMu      sync.RWMutex
	sseClients map[chan []byte]struct{}

	ticketMu   sync.Mutex
	sseTickets map[string]time.Time
}

func NewServer(cfg config.Config, store *db.Store) *Server {
	host, _ := os.Hostname()
	rb := make([]byte, 4)
	_, _ = rand.Read(rb)
	holderID := fmt.Sprintf("%s-%d-%s", host, os.Getpid(), hex.EncodeToString(rb))
	s := &Server{
		cfg:           cfg,
		store:         store,
		mux:           http.NewServeMux(),
		shutdownCh:    make(chan struct{}),
		pricingSyncer: pricing.NewSyncer(cfg, store, holderID),
		clock:         func() time.Time { return time.Now().UTC() },
		sseClients:    make(map[chan []byte]struct{}),
		sseTickets:    make(map[string]time.Time),
	}
	s.registerRoutes()
	s.ensureRollupBackfillOnStartup()
	s.ensureQuotaBackfillOnStartup()
	return s
}

func (s *Server) CloseSSE() {
	select {
	case <-s.shutdownCh:
	default:
		close(s.shutdownCh)
	}
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.CORSOrigin != "" {
			w.Header().Set("Access-Control-Allow-Origin", s.cfg.CORSOrigin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if s.cfg.APIToken != "" && r.URL.Path != "/api/v1/health" {
			authed := false
			if r.URL.Path == "/api/v1/stream/live" {
				if ticket := strings.TrimSpace(r.URL.Query().Get("ticket")); ticket != "" {
					authed = s.consumeSSETicket(ticket)
				}
			}
			if !authed {
				auth := strings.TrimSpace(r.Header.Get("Authorization"))
				expected := "Bearer " + s.cfg.APIToken
				if len(auth) == len(expected) && subtle.ConstantTimeCompare([]byte(auth), []byte(expected)) == 1 {
					authed = true
				}
			}
			if !authed {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
		}
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) registerRoutes() {
	// Unauthenticated liveness probe (minimal payload)
	s.mux.HandleFunc("GET /api/v1/health", s.handleLiveness)
	// Authenticated operational status & measurable collection completeness
	s.mux.HandleFunc("GET /api/v1/status", s.handleStatus)

	s.mux.HandleFunc("POST /api/v1/ingest/usage-batch", s.handleIngestBatch)
	s.mux.HandleFunc("POST /api/v1/ingest/heartbeat", s.handleHeartbeat)
	s.mux.HandleFunc("GET /api/v1/summary", s.handleSummary)
	s.mux.HandleFunc("GET /api/v1/requests", s.handleListRequests)

	// Subscriptions & Billing Period Ledger (H1.4 / H1.1)
	s.mux.HandleFunc("GET /api/v1/subscriptions", s.handleListSubscriptions)
	s.mux.HandleFunc("PUT /api/v1/subscriptions/{id}", s.handleUpsertSubscription)
	s.mux.HandleFunc("DELETE /api/v1/subscriptions/{id}", s.handleDeleteSubscription)
	s.mux.HandleFunc("GET /api/v1/subscriptions/{id}/billing-periods", s.handleListBillingPeriods)
	s.mux.HandleFunc("POST /api/v1/subscriptions/{id}/billing-periods", s.handleCreateBillingPeriod)
	s.mux.HandleFunc("PUT /api/v1/billing-periods/{id}", s.handleUpsertBillingPeriod)
	s.mux.HandleFunc("GET /api/v1/billing-periods/{id}/charges", s.handleListBillingPeriodCharges)
	s.mux.HandleFunc("POST /api/v1/billing-periods/{id}/charges", s.handleAddSubscriptionCharge)
	s.mux.HandleFunc("POST /api/v1/billing-periods/{id}/confirm", s.handleConfirmBillingPeriod)

	// Upstream Account Registry & Time-Windowed Subscription Links (H1.2 / P0.2)
	s.mux.HandleFunc("GET /api/v1/upstream-accounts", s.handleListUpstreamAccounts)
	s.mux.HandleFunc("PUT /api/v1/upstream-accounts/{id}", s.handleUpsertUpstreamAccount)
	s.mux.HandleFunc("POST /api/v1/upstream-accounts/{id}/subscription-link/preview", s.handlePreviewLinkAccountSubscription)
	s.mux.HandleFunc("POST /api/v1/upstream-accounts/{id}/subscription-link", s.handleLinkAccountSubscription)

	// Rollup & Quota Migration Backfill Admin Endpoints
	s.mux.HandleFunc("POST /api/v1/admin/rollup-backfill", s.handleRunRollupBackfill)
	s.mux.HandleFunc("POST /api/v1/admin/quota-backfill", s.handleRunQuotaBackfill)

	// Quota Snapshots (H1.7 / Remaining Quota by Window)
	s.mux.HandleFunc("GET /api/v1/quotas", s.handleListQuotas)
	s.mux.HandleFunc("POST /api/v1/quotas", s.handleRecordQuotaSnapshot)
	s.mux.HandleFunc("POST /api/v1/quotas/batch", s.handleRecordQuotaSnapshotBatch)

	// Pricing, Automated Catalogue Sync & Auditable Repricing (UX-02.1)
	s.mux.HandleFunc("GET /api/v1/pricing", s.handleListPricing)
	s.mux.HandleFunc("PUT /api/v1/pricing/{id}", s.handleUpsertPricing)
	s.mux.HandleFunc("DELETE /api/v1/pricing/{id}", s.handleDeletePricing)
	s.mux.HandleFunc("GET /api/v1/pricing/sync/status", s.handlePricingSyncStatus)
	s.mux.HandleFunc("POST /api/v1/pricing/sync", s.handleTriggerPricingSync)
	s.mux.HandleFunc("GET /api/v1/pricing/sync/runs", s.handleListPricingSyncRuns)
	s.mux.HandleFunc("POST /api/v1/pricing/reprice/preview", s.handlePreviewReprice)
	s.mux.HandleFunc("POST /api/v1/pricing/reprice", s.handleReprice)
	s.mux.HandleFunc("GET /api/v1/pricing/reprice/jobs", s.handleListRepriceJobs)

	// Client Key HMAC Attribution
	s.mux.HandleFunc("GET /api/v1/client-identities", s.handleListClientIdentities)
	s.mux.HandleFunc("PUT /api/v1/client-identities/{id}", s.handleUpsertClientIdentity)
	s.mux.HandleFunc("DELETE /api/v1/client-identities/{id}", s.handleDeleteClientIdentity)
	s.mux.HandleFunc("POST /api/v1/client-identities/hash", s.handleHashClientKey)

	s.mux.HandleFunc("GET /api/v1/alerts", s.handleListAlerts)
	s.mux.HandleFunc("POST /api/v1/backup", s.handleBackup)
	s.mux.HandleFunc("POST /api/v1/portability/import", s.handlePortableImport)
	s.mux.HandleFunc("POST /api/v1/stream/ticket", s.handleIssueSSETicket)
	s.mux.HandleFunc("GET /api/v1/stream/live", s.handleLiveSSE)
}

func (s *Server) issueSSETicket() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	t := hex.EncodeToString(b)
	now := time.Now()
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	for k, exp := range s.sseTickets {
		if now.After(exp) {
			delete(s.sseTickets, k)
		}
	}
	if len(s.sseTickets) >= maxSSETickets {
		return "", fmt.Errorf("ticket_cap_exceeded")
	}
	s.sseTickets[t] = now.Add(sseTicketTTL)
	return t, nil
}

func (s *Server) consumeSSETicket(ticket string) bool {
	now := time.Now()
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	exp, ok := s.sseTickets[ticket]
	if !ok {
		return false
	}
	delete(s.sseTickets, ticket)
	return now.Before(exp)
}

// --- DTOs ---

type IngestUsageEvent struct {
	ProxyInstanceID       string            `json:"proxy_instance_id"`
	RequestID             string            `json:"request_id"`
	TraceID               string            `json:"trace_id,omitempty"`
	SelectionID           string            `json:"selection_id,omitempty"`
	SessionIDHash         string            `json:"session_id_hash,omitempty"`
	RequestedAtMs         int64             `json:"requested_at_ms"`
	CollectionSource      string            `json:"collection_source"`
	ProviderID            string            `json:"provider_id"`
	ExecutorType          string            `json:"executor_type,omitempty"`
	AuthID                string            `json:"auth_id,omitempty"`
	AuthIndex             string            `json:"auth_index,omitempty"`
	AccountID             string            `json:"account_id,omitempty"`
	AuthType              string            `json:"auth_type,omitempty"`
	SubscriptionID        string            `json:"subscription_id,omitempty"`
	RequestedAlias        string            `json:"requested_alias,omitempty"`
	ExecutedModel         string            `json:"executed_model"`
	ResponseModel         string            `json:"response_model,omitempty"`
	ReasoningEffort       string            `json:"reasoning_effort,omitempty"`
	ServiceTier           string            `json:"service_tier,omitempty"`
	Stream                bool              `json:"stream"`
	ClientKeyHash         string            `json:"client_key_hash,omitempty"`
	LatencyMs             int64             `json:"latency_ms"`
	TTFTMs                *int64            `json:"ttft_ms,omitempty"`
	Failed                bool              `json:"failed"`
	HTTPStatus            int               `json:"http_status,omitempty"`
	FailureCategory       string            `json:"failure_category,omitempty"`
	InputTokens           int64             `json:"input_tokens"`
	OutputTokens          int64             `json:"output_tokens"`
	ReasoningTokens       int64             `json:"reasoning_tokens"`
	CachedTokens          int64             `json:"cached_tokens"`
	CacheReadTokens       int64             `json:"cache_read_tokens"`
	CacheCreationTokens   int64             `json:"cache_creation_tokens"`
	CacheCreation5mTokens *int64            `json:"cache_creation_5m_tokens,omitempty"`
	CacheCreation1hTokens *int64            `json:"cache_creation_1h_tokens,omitempty"`
	TotalTokens           int64             `json:"total_tokens"`
	SafeHeaders           map[string]string `json:"safe_headers,omitempty"`
}

type IngestBatchRequest struct {
	CollectorVersion string             `json:"collector_version"`
	ProxyInstanceID  string             `json:"proxy_instance_id"`
	CollectionSource string             `json:"collection_source"`
	Events           []IngestUsageEvent `json:"events"`
}

type HeartbeatRequest struct {
	ProxyInstanceID          string  `json:"proxy_instance_id"`
	CollectorKind            string  `json:"collector_kind"`
	CollectorVersion         string  `json:"collector_version"`
	Status                   string  `json:"status"`
	BufferDepth              int     `json:"buffer_depth"`
	SpoolBytes               int64   `json:"spool_bytes"`
	EventsReceived           int64   `json:"events_received,omitempty"`
	EventsAccepted           int64   `json:"events_accepted"`
	EventsPersisted          int64   `json:"events_persisted,omitempty"`
	EventsRejected           int64   `json:"events_rejected,omitempty"`
	EventsPending            int64   `json:"events_pending,omitempty"`
	EventsDropped            int64   `json:"events_dropped"`
	AvgCallbackUs            float64 `json:"avg_callback_us"`
	LastError                string  `json:"last_error"`
	CompletenessPct          float64 `json:"completeness_pct,omitempty"`
	FinancialReportingStatus string  `json:"financial_reporting_status,omitempty"`
}

type SubscriptionDTO struct {
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	ProviderID       string            `json:"provider_id"`
	PlanName         string            `json:"plan_name"`
	BillingMode      string            `json:"billing_mode"`
	Currency         string            `json:"currency"`
	MonthlyFeeMicros int64             `json:"monthly_fee_micros"`
	OverageMicros    int64             `json:"overage_micros"`
	BillingFrequency string            `json:"billing_frequency"`
	BillingAnchorDay int               `json:"billing_anchor_day"`
	ActivatedAtMs    int64             `json:"activated_at_ms,omitempty"`
	CancelledAtMs    *int64            `json:"cancelled_at_ms,omitempty"`
	ArchivedAtMs     *int64            `json:"archived_at_ms,omitempty"`
	CostProvenance   string            `json:"cost_provenance"`
	AllocationMethod string            `json:"allocation_method"`
	Labels           map[string]string `json:"labels"`
}

type BillingPeriodDTO struct {
	ID                   string `json:"id"`
	SubscriptionID       string `json:"subscription_id"`
	PeriodStartMs        int64  `json:"period_start_ms"`
	PeriodEndMs          int64  `json:"period_end_ms"`
	Status               string `json:"status"`
	Currency             string `json:"currency"`
	BaseFeeMicros        int64  `json:"base_fee_micros"`
	OverageMicros        int64  `json:"overage_micros"`
	ConfirmedTotalMicros *int64 `json:"confirmed_total_micros"`
	ConfirmedChargesSum  int64  `json:"confirmed_charges_sum_micros"`
}

type SubscriptionChargeDTO struct {
	ID              string `json:"id"`
	BillingPeriodID string `json:"billing_period_id"`
	ChargeType      string `json:"charge_type"` // base_fee | overage | credit | tax | payg_invoice
	Provenance      string `json:"provenance"`  // confirmed | configured_estimate
	Currency        string `json:"currency"`
	AmountMicros    int64  `json:"amount_micros"`
	ChargedAtMs     int64  `json:"charged_at_ms"`
	Notes           string `json:"notes"`
}

type UpstreamAccountDTO struct {
	ID                   string `json:"id"`
	ProxyInstanceID      string `json:"proxy_instance_id"`
	ProviderID           string `json:"provider_id"`
	AuthID               string `json:"auth_id"`
	AuthIndex            string `json:"auth_index"`
	AccountLabel         string `json:"account_label"`
	AuthType             string `json:"auth_type"`
	Status               string `json:"status"`
	FirstSeenAtMs        int64  `json:"first_seen_at_ms"`
	RetiredAtMs          *int64 `json:"retired_at_ms,omitempty"`
	ActiveSubscriptionID string `json:"active_subscription_id"`
}

type QuotaSnapshotDTO struct {
	ID                int64    `json:"id,omitempty"`
	ProxyInstanceID   string   `json:"proxy_instance_id,omitempty"`
	UpstreamAccountID string   `json:"upstream_account_id"`
	SubscriptionID    string   `json:"subscription_id,omitempty"`
	SubscriptionName  string   `json:"subscription_name,omitempty"`
	ProviderID        string   `json:"provider_id,omitempty"`
	AccountLabel      string   `json:"account_label,omitempty"`
	AccountID         string   `json:"account_id,omitempty"`
	AuthID            string   `json:"auth_id,omitempty"`
	AuthIndex         string   `json:"auth_index,omitempty"`
	ObservedAtMs      int64    `json:"observed_at_ms"`
	WindowKind        string   `json:"window_kind"`
	ModelScope        string   `json:"model_scope"`
	Provenance        string   `json:"provenance"` // provider_reported | local_count | estimated | unknown
	UtilizationPct    *float64 `json:"utilization_pct"`
	RemainingPct      *float64 `json:"remaining_pct"`
	RemainingUnits    *int64   `json:"remaining_units"`
	LimitUnits        *int64   `json:"limit_units"`
	UnitLabel         string   `json:"unit_label"`
	ResetsAtMs        *int64   `json:"resets_at_ms"`
	RateLimited       bool     `json:"rate_limited"`
	WindowStatus      string   `json:"window_status,omitempty"`
	PlanType          string   `json:"plan_type,omitempty"`
	WindowSeconds     *int64   `json:"window_seconds,omitempty"`
	SourceEventID     *int64   `json:"source_event_id,omitempty"`
	AgeMs             int64    `json:"age_ms"`
	IsExpired         bool     `json:"is_expired"`
	IsStale           bool     `json:"is_stale"`
}

type PricingScheduleDTO struct {
	ID                      string   `json:"id"`
	ProviderID              string   `json:"provider_id"`
	ModelID                 string   `json:"model_id"`
	SourceProviderID        string   `json:"source_provider_id,omitempty"`
	SourceModelID           string   `json:"source_model_id,omitempty"`
	MatchReason             string   `json:"match_reason,omitempty"`
	Unit                    string   `json:"unit,omitempty"`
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
	Version                 int      `json:"version,omitempty"`
	ObservedAtMs            *int64   `json:"observed_at_ms,omitempty"`
	ValidatedAtMs           *int64   `json:"validated_at_ms,omitempty"`
	IsLegacyBaseline        bool     `json:"is_legacy_baseline,omitempty"`
	CacheReadSupported      *bool    `json:"cache_read_supported,omitempty"`
	CacheWrite5mSupported   *bool    `json:"cache_write_5m_supported,omitempty"`
	CacheWrite1hSupported   *bool    `json:"cache_write_1h_supported,omitempty"`
	ReasoningRateMode       string   `json:"reasoning_rate_mode,omitempty"`
	UnsupportedDimensions   []string `json:"unsupported_dimensions,omitempty"`
	Status                  string   `json:"status,omitempty"`
	FreshnessStatus         string   `json:"freshness_status,omitempty"`
	Notes                   string   `json:"notes"`
}

type ClientIdentityDTO struct {
	ID              string `json:"id"`
	IdentityGroupID string `json:"identity_group_id"`
	ClientKeyHash   string `json:"client_key_hash"`
	KeyLabel        string `json:"key_label"`
	HarnessID       string `json:"harness_id"`
	ProjectID       string `json:"project_id"`
	AgentID         string `json:"agent_id"`
	Team            string `json:"team"`
	Environment     string `json:"environment"`
	CostCentre      string `json:"cost_centre"`
	Status          string `json:"status"`
}

type collectorHealthSummary struct {
	ProxyInstanceID          string   `json:"proxy_instance_id"`
	CollectorKind            string   `json:"collector_kind"`
	Status                   string   `json:"status"`
	ReportedAtMs             int64    `json:"reported_at_ms"`
	BufferDepth              int      `json:"buffer_depth"`
	SpoolBytes               int64    `json:"spool_bytes"`
	EventsReceived           int64    `json:"events_received"`
	EventsAccepted           int64    `json:"events_accepted"`
	EventsPersisted          int64    `json:"events_persisted"`
	EventsRejected           int64    `json:"events_rejected"`
	EventsPending            int64    `json:"events_pending"`
	EventsDropped            int64    `json:"events_dropped"`
	AvgCallbackUs            float64  `json:"avg_callback_us"`
	CompletenessPct          *float64 `json:"completeness_pct"`
	FinancialReportingStatus string   `json:"financial_reporting_status"`
}

const collectorStaleAfterMs = int64(120_000) // 2 minutes without heartbeat -> stale

// --- Handlers ---

func (s *Server) handleLiveness(w http.ResponseWriter, r *http.Request) {
	if err := s.store.SQL.PingContext(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "degraded"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
}

func (s *Server) loadCollectorHealth(ctx context.Context) ([]collectorHealthSummary, *float64, string) {
	collectors := []collectorHealthSummary{}
	now := s.nowMs()
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT h.proxy_instance_id, h.collector_kind, h.status, h.reported_at, h.buffer_depth, h.spool_bytes,
		       h.events_received, h.events_accepted, h.events_persisted, h.events_rejected, h.events_pending, h.events_dropped, h.avg_callback_us
		FROM collector_heartbeats h
		INNER JOIN (
			SELECT proxy_instance_id, MAX(id) AS max_id
			FROM collector_heartbeats
			GROUP BY proxy_instance_id
		) latest ON h.id = latest.max_id
		ORDER BY h.reported_at DESC
	`)
	var sumPersisted, sumDropped, sumRejected, sumPending int64
	hasQueueCollector := false
	hasDegraded := false
	hasStale := false
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var cr collectorHealthSummary
			if scanErr := rows.Scan(
				&cr.ProxyInstanceID, &cr.CollectorKind, &cr.Status, &cr.ReportedAtMs, &cr.BufferDepth, &cr.SpoolBytes,
				&cr.EventsReceived, &cr.EventsAccepted, &cr.EventsPersisted, &cr.EventsRejected, &cr.EventsPending, &cr.EventsDropped, &cr.AvgCallbackUs,
			); scanErr == nil {
				// Backward compatibility with legacy heartbeats that only reported events_accepted
				persisted := cr.EventsPersisted
				if persisted == 0 && cr.EventsAccepted > 0 && cr.EventsPending == 0 && cr.EventsRejected == 0 {
					persisted = cr.EventsAccepted
					cr.EventsPersisted = persisted
				}
				if cr.EventsReceived == 0 {
					cr.EventsReceived = cr.EventsAccepted + cr.EventsDropped
				}
				denom := persisted + cr.EventsDropped + cr.EventsRejected + cr.EventsPending
				pct := 100.0
				if denom > 0 {
					pct = math.Round(float64(persisted)*1000000.0/float64(denom)) / 10000.0
				}
				cr.CompletenessPct = &pct

				stale := now-cr.ReportedAtMs > collectorStaleAfterMs
				if stale {
					cr.Status = "stale"
					cr.FinancialReportingStatus = "stale"
					hasStale = true
				} else if cr.EventsDropped > 0 || cr.EventsRejected > 0 || strings.HasPrefix(cr.CollectorKind, "queue_") {
					cr.FinancialReportingStatus = "incomplete"
				} else if cr.Status == "spooling" || cr.Status == "degraded" || cr.Status == "error" || cr.EventsPending > 0 {
					cr.FinancialReportingStatus = "degraded"
					hasDegraded = true
				} else {
					cr.FinancialReportingStatus = "complete"
				}

				sumPersisted += persisted
				sumDropped += cr.EventsDropped
				sumRejected += cr.EventsRejected
				sumPending += cr.EventsPending
				if strings.HasPrefix(cr.CollectorKind, "queue_") {
					hasQueueCollector = true
				}
				collectors = append(collectors, cr)
			}
		}
	}

	// P1 fix: Never claim 100% / "complete" when no collector has ever reported a heartbeat!
	if len(collectors) == 0 {
		return collectors, nil, "unknown"
	}

	overallVal := 100.0
	denom := sumPersisted + sumDropped + sumRejected + sumPending
	if denom > 0 {
		overallVal = math.Round(float64(sumPersisted)*1000000.0/float64(denom)) / 10000.0
	}
	overallStatus := "complete"
	if sumDropped > 0 || sumRejected > 0 || hasQueueCollector {
		overallStatus = "incomplete"
	} else if hasStale {
		overallStatus = "stale"
	} else if hasDegraded || sumPending > 0 {
		overallStatus = "degraded"
	}
	return collectors, &overallVal, overallStatus
}

func (s *Server) handleRunRollupBackfill(w http.ResponseWriter, r *http.Request) {
	st, err := s.RunRollupBackfill(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "rollup_backfill": st})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rollup_backfill": st})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var totalEvents int64
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM usage_events`).Scan(&totalEvents)
	var lastIngested sql.NullInt64
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT MAX(ingested_at) FROM usage_events`).Scan(&lastIngested)
	collectors, overallPct, overallStatus := s.loadCollectorHealth(ctx)
	backfill := s.GetRollupBackfillStatus(ctx)
	if backfill.Status != "complete" {
		overallStatus = "migrating"
	}

	var lastPtr *int64
	if lastIngested.Valid {
		v := lastIngested.Int64
		lastPtr = &v
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":                      "ok",
		"version":                     ServiceVersion,
		"db_driver":                   s.store.Driver,
		"db_size_bytes":               s.store.DBFileSize(),
		"total_events":                totalEvents,
		"last_ingested_at_ms":         lastPtr,
		"hmac_salt_ephemeral":         s.cfg.HMACSaltEphemeral,
		"collection_completeness_pct": overallPct,
		"financial_reporting_status":  overallStatus,
		"rollup_backfill":             backfill,
		"collectors":                  collectors,
	})
}

func (s *Server) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	var req HeartbeatRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if req.ProxyInstanceID == "" {
		req.ProxyInstanceID = "proxy-primary"
	}
	if req.CollectorKind == "" {
		req.CollectorKind = "native_plugin"
	}
	if req.Status == "" {
		req.Status = "healthy"
	}
	if req.EventsReceived == 0 {
		req.EventsReceived = req.EventsAccepted + req.EventsDropped
	}
	if req.EventsPersisted == 0 && req.EventsAccepted > 0 && req.EventsPending == 0 && req.EventsRejected == 0 {
		req.EventsPersisted = req.EventsAccepted
	}
	now := s.nowMs()
	ctx := r.Context()
	s.ensureProxyInstance(ctx, s.store.SQL, req.ProxyInstanceID, req.CollectorKind, now)

	completeInt := 1
	if req.EventsDropped > 0 || req.EventsRejected > 0 || strings.HasPrefix(req.CollectorKind, "queue_") {
		completeInt = 0
	}
	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO collector_heartbeats(
			proxy_instance_id, collector_kind, collector_version, reported_at, status, buffer_depth, spool_bytes,
			events_received, events_accepted, events_persisted, events_rejected, events_pending, events_dropped,
			avg_callback_us, last_error, lossless_guarantee
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`), req.ProxyInstanceID, req.CollectorKind, req.CollectorVersion, now, req.Status, req.BufferDepth, req.SpoolBytes,
		req.EventsReceived, req.EventsAccepted, req.EventsPersisted, req.EventsRejected, req.EventsPending, req.EventsDropped,
		req.AvgCallbackUs, req.LastError, completeInt)
	if err != nil {
		internalError(w, "record heartbeat", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "reported_at_ms": now})
}

func (s *Server) handleIngestBatch(w http.ResponseWriter, r *http.Request) {
	var req IngestBatchRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid batch JSON"})
		return
	}
	accepted, dedup, rejected, err := s.IngestEvents(r.Context(), req.ProxyInstanceID, req.CollectionSource, req.Events)
	if err != nil {
		internalError(w, "ingest batch", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"accepted":     accepted,
		"deduplicated": dedup,
		"rejected":     rejected,
	})
}

func (s *Server) IngestFromQueue(ctx context.Context, source string, recs []collector.QueueUsageRecord) (int, int, error) {
	events := make([]IngestUsageEvent, 0, len(recs))
	for _, r := range recs {
		events = append(events, IngestUsageEvent{
			ProxyInstanceID:  s.cfg.ProxyInstanceID,
			RequestID:        r.RequestID,
			RequestedAtMs:    r.RequestedAtMs,
			CollectionSource: source,
			ProviderID:       r.Provider,
			AuthID:           r.AuthID,
			AuthIndex:        r.AuthIndex,
			RequestedAlias:   r.Alias,
			ExecutedModel:    r.Model,
			ClientKeyHash:    r.ClientKeyHash,
			LatencyMs:        r.LatencyMs,
			Failed:           r.Failed,
			HTTPStatus:       r.HTTPStatus,
			InputTokens:      r.InputTokens,
			OutputTokens:     r.OutputTokens,
			ReasoningTokens:  r.ReasoningTokens,
			CachedTokens:     r.CachedTokens,
			TotalTokens:      r.TotalTokens,
		})
	}
	acc, dedup, _, err := s.IngestEvents(ctx, s.cfg.ProxyInstanceID, source, events)
	return acc, dedup, err
}

// resolveOrCreateUpstreamAccount maps (proxy_instance_id, provider_id, auth_id, auth_index, account_id)
// to a stable upstream_accounts.id without ever storing secret credentials.
func (s *Server) resolveOrCreateUpstreamAccount(
	ctx context.Context,
	tx *sql.Tx,
	instID, provID, authID, authIndex, accountID, authType string,
	now int64,
) (string, error) {
	authID = strings.TrimSpace(authID)
	authIndex = strings.TrimSpace(authIndex)
	accountID = strings.TrimSpace(accountID)
	if authID == "" && authIndex == "" && accountID == "" {
		return "", nil
	}
	// P1 fix: Include proxy_instance_id in account hash so identical auth_ids on two proxy instances NEVER collide!
	rawKey := instID + "|" + provID + "|" + authID + "|" + authIndex + "|" + accountID
	acctHash := engine.HMACKeyHash(s.cfg.HMACSalt, rawKey)

	var existingID string
	err := tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT id FROM upstream_accounts
		WHERE proxy_instance_id = ? AND provider_id = ? AND account_key_hash = ?
		LIMIT 1
	`), instID, provID, acctHash).Scan(&existingID)
	if err == nil && existingID != "" {
		return existingID, nil
	}
	// Also check explicit auth_id match (preserves identity if auth_index shifts)
	if authID != "" {
		err = tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT id FROM upstream_accounts
			WHERE proxy_instance_id = ? AND provider_id = ? AND auth_id = ?
			ORDER BY first_seen_at ASC LIMIT 1
		`), instID, provID, authID).Scan(&existingID)
		if err == nil && existingID != "" {
			return existingID, nil
		}
	}

	newID := "acct-" + acctHash[:16]
	label := provID
	if accountID != "" {
		label = provID + " (" + accountID + ")"
	} else if authID != "" {
		short := authID
		if len(short) > 18 {
			short = short[:18]
		}
		label = provID + " (" + short + ")"
	} else if authIndex != "" {
		label = provID + " #" + authIndex
	}
	if authType == "" {
		authType = "oauth"
	}
	_, insErr := tx.ExecContext(ctx, s.store.Rebind(s.ignoreInsert(`
		INSERT INTO upstream_accounts(id, proxy_instance_id, provider_id, auth_id, auth_index, account_key_hash, account_label, auth_type, status, first_seen_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
	`)), newID, instID, provID, authID, authIndex, acctHash, label, authType, now)
	if insErr != nil {
		return "", insErr
	}
	return newID, nil
}

// resolveSubscriptionForAccountAt resolves the subscription assigned to upstream_account_id
// at exact request timestamp requestedAtMs using time-windowed account_subscription_links.
// Unresolved accounts remain explicitly unattributed ("" -> SQL NULL), NEVER dumped into a provider default!
func (s *Server) resolveSubscriptionForAccountAt(ctx context.Context, tx *sql.Tx, upstreamAccountID string, requestedAtMs int64) string {
	if upstreamAccountID == "" {
		return ""
	}
	var subID string
	err := tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT subscription_id FROM account_subscription_links
		WHERE upstream_account_id = ?
		  AND effective_from <= ?
		  AND (effective_to IS NULL OR effective_to > ?)
		ORDER BY effective_from DESC
		LIMIT 1
	`), upstreamAccountID, requestedAtMs, requestedAtMs).Scan(&subID)
	if err != nil {
		return ""
	}
	return subID
}

type rollupDelta struct {
	bucketStart           int64
	proxyInstanceID       string
	providerID            string
	subscriptionID        string
	harnessID             string
	projectID             string
	agentID               string
	executedModel         string
	attributionStatus     string
	currency              string
	requests              int64
	successes             int64
	failed                int64
	rateLimited           int64
	priced                int64
	unpriced              int64
	inputUncached         int64
	cacheRead             int64
	cacheWrite            int64
	outputNonReason       int64
	reasoning             int64
	totalTokens           int64
	apiEquivMicros        int64
	meteredActualMicros   int64
	latencySumMs          int64
	latencyHist           map[int64]int64
}

func (s *Server) upsertRollupDelta(ctx context.Context, tx *sql.Tx, d *rollupDelta) error {
	var existingHistJSON string
	err := tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT latency_hist_json FROM usage_rollups_hourly
		WHERE bucket_start=? AND proxy_instance_id=? AND provider_id=? AND subscription_id=?
		  AND harness_id=? AND project_id=? AND agent_id=? AND executed_model=? AND attribution_status=? AND currency=?
	`), d.bucketStart, d.proxyInstanceID, d.providerID, d.subscriptionID,
		d.harnessID, d.projectID, d.agentID, d.executedModel, d.attributionStatus, d.currency).Scan(&existingHistJSON)

	merged := map[int64]int64{}
	if err == nil && existingHistJSON != "" {
		_ = json.Unmarshal([]byte(existingHistJSON), &merged)
	}
	for k, v := range d.latencyHist {
		merged[k] += v
	}
	histBytes, _ := json.Marshal(merged)

	_, execErr := tx.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO usage_rollups_hourly(
			bucket_start, proxy_instance_id, provider_id, subscription_id, harness_id, project_id, agent_id,
			executed_model, attribution_status, currency,
			request_count, success_count, failed_count, rate_limit_count, priced_request_count, unpriced_request_count,
			input_uncached_tokens, cache_read_tokens, cache_write_tokens, output_non_reason_tokens, reasoning_tokens, total_tokens,
			api_equiv_micros, metered_actual_micros, latency_sum_ms, latency_hist_json
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(bucket_start, proxy_instance_id, provider_id, subscription_id, harness_id, project_id, agent_id, executed_model, attribution_status, currency)
		DO UPDATE SET
			request_count = usage_rollups_hourly.request_count + excluded.request_count,
			success_count = usage_rollups_hourly.success_count + excluded.success_count,
			failed_count = usage_rollups_hourly.failed_count + excluded.failed_count,
			rate_limit_count = usage_rollups_hourly.rate_limit_count + excluded.rate_limit_count,
			priced_request_count = usage_rollups_hourly.priced_request_count + excluded.priced_request_count,
			unpriced_request_count = usage_rollups_hourly.unpriced_request_count + excluded.unpriced_request_count,
			input_uncached_tokens = usage_rollups_hourly.input_uncached_tokens + excluded.input_uncached_tokens,
			cache_read_tokens = usage_rollups_hourly.cache_read_tokens + excluded.cache_read_tokens,
			cache_write_tokens = usage_rollups_hourly.cache_write_tokens + excluded.cache_write_tokens,
			output_non_reason_tokens = usage_rollups_hourly.output_non_reason_tokens + excluded.output_non_reason_tokens,
			reasoning_tokens = usage_rollups_hourly.reasoning_tokens + excluded.reasoning_tokens,
			total_tokens = usage_rollups_hourly.total_tokens + excluded.total_tokens,
			api_equiv_micros = usage_rollups_hourly.api_equiv_micros + excluded.api_equiv_micros,
			metered_actual_micros = usage_rollups_hourly.metered_actual_micros + excluded.metered_actual_micros,
			latency_sum_ms = usage_rollups_hourly.latency_sum_ms + excluded.latency_sum_ms,
			latency_hist_json = excluded.latency_hist_json
	`), d.bucketStart, d.proxyInstanceID, d.providerID, d.subscriptionID, d.harnessID, d.projectID, d.agentID,
		d.executedModel, d.attributionStatus, d.currency,
		d.requests, d.successes, d.failed, d.rateLimited, d.priced, d.unpriced,
		d.inputUncached, d.cacheRead, d.cacheWrite, d.outputNonReason, d.reasoning, d.totalTokens,
		d.apiEquivMicros, d.meteredActualMicros, d.latencySumMs, string(histBytes))
	return execErr
}

// recordHeaderQuotaSnapshot parses provider-reported rate-limit headers (including
// Anthropic unified 5h/7d/monthly windows and generic request/token pairs) into
// quota_snapshots, surfacing SQL errors instead of ignoring them.
func (s *Server) recordHeaderQuotaSnapshot(
	ctx context.Context,
	tx *sql.Tx,
	acctID, subID string,
	observedAtMs int64,
	sourceEventID *int64,
	safeHeaders map[string]string,
	httpStatus int,
) error {
	_, err := s.insertParsedHeaderQuotas(ctx, tx, acctID, subID, observedAtMs, sourceEventID, safeHeaders, httpStatus)
	return err
}

func (s *Server) IngestEvents(ctx context.Context, defaultInstance, defaultSource string, events []IngestUsageEvent) (accepted, dedup, rejected int, err error) {
	if len(events) == 0 {
		return 0, 0, 0, nil
	}
	// Serialize against historical rollup backfill/rebuilds so concurrent ingestion never double-counts
	s.rollupMu.Lock()
	defer s.rollupMu.Unlock()

	now := s.nowMs()
	staleAfter := s.staleAfterMs()
	schedules := s.loadPricingSchedules(ctx)
	identities := s.loadClientIdentitiesByHash(ctx)
	subBillingMode := s.loadSubscriptionBillingModes(ctx)

	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	seenInstances := map[string]bool{}
	seenProviders := map[string]bool{}
	rollups := map[string]*rollupDelta{}
	var broadcasts []map[string]any

	insertQ := `
		INSERT INTO usage_events(
			proxy_instance_id, request_id, trace_id, selection_id, session_id_hash,
			requested_at, ingested_at, collection_source,
			provider_id, executor_type, upstream_account_id, subscription_id,
			requested_alias, executed_model, response_model, is_substituted, reasoning_effort, service_tier, stream,
			client_key_hash, client_identity_id, harness_id, project_id, agent_id, attribution_status,
			latency_ms, ttft_ms, failed, http_status, failure_category,
			token_quality, input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
			pricing_schedule_id, pricing_schedule_version, pricing_source, pricing_match_reason, pricing_validated_at, pricing_fresh_at_ingest,
			pricing_status, api_equiv_currency, api_equiv_micros, metered_actual_micros, safe_headers_json
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`
	if s.store.Driver == "sqlite" {
		insertQ = strings.Replace(insertQ, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
	} else {
		insertQ = insertQ + " ON CONFLICT(proxy_instance_id, request_id) DO NOTHING RETURNING id"
	}
	insertQ = s.store.Rebind(insertQ)

	for _, ev := range events {
		if strings.TrimSpace(ev.RequestID) == "" || strings.TrimSpace(ev.ExecutedModel) == "" {
			rejected++
			continue
		}
		instID := ev.ProxyInstanceID
		if instID == "" {
			instID = defaultInstance
		}
		if instID == "" {
			instID = "proxy-primary"
		}
		src := ev.CollectionSource
		if src == "" {
			src = defaultSource
		}
		if src == "" {
			src = "native_plugin"
		}
		prov := strings.ToLower(strings.TrimSpace(ev.ProviderID))
		if prov == "" {
			prov = "unknown"
		}
		reqAt := ev.RequestedAtMs
		if reqAt == 0 {
			reqAt = now
		}
		tier := ev.ServiceTier
		if tier == "" {
			tier = "standard"
		}
		effort := ev.ReasoningEffort
		if effort == "" {
			effort = "none"
		}
		httpStatus := ev.HTTPStatus
		if httpStatus == 0 {
			if ev.Failed {
				httpStatus = 500
			} else {
				httpStatus = 200
			}
		}

		if !seenInstances[instID] {
			s.ensureProxyInstance(ctx, tx, instID, src, now)
			seenInstances[instID] = true
		}
		if !seenProviders[prov] {
			s.ensureProvider(ctx, tx, prov, now)
			seenProviders[prov] = true
		}

		// H1.2: Resolve upstream account and time-windowed subscription link (NO provider-wide default fallback!)
		acctID, acctErr := s.resolveOrCreateUpstreamAccount(ctx, tx, instID, prov, ev.AuthID, ev.AuthIndex, ev.AccountID, ev.AuthType, now)
		if acctErr != nil {
			return accepted, dedup, rejected, acctErr
		}
		resolvedSubID := strings.TrimSpace(ev.SubscriptionID)
		if resolvedSubID == "" && acctID != "" {
			resolvedSubID = s.resolveSubscriptionForAccountAt(ctx, tx, acctID, reqAt)
		}

		breakdown := engine.NormalizeTokens(prov, engine.RawTokenCounters{
			InputTokens:           ev.InputTokens,
			OutputTokens:          ev.OutputTokens,
			ReasoningTokens:       ev.ReasoningTokens,
			CachedTokens:          ev.CachedTokens,
			CacheReadTokens:       ev.CacheReadTokens,
			CacheCreationTokens:   ev.CacheCreationTokens,
			CacheCreation5mTokens: ev.CacheCreation5mTokens,
			CacheCreation1hTokens: ev.CacheCreation1hTokens,
			TotalTokens:           ev.TotalTokens,
		})

		sched := matchScheduleAt(schedules, prov, ev.ExecutedModel, tier, breakdown.InputUncachedTokens+breakdown.CacheReadTokens, reqAt, now, staleAfter, false)
		priced := engine.PriceEvent(breakdown, sched, ev.Failed)

		var clientIdentID, harnessID, projectID, agentID sql.NullString
		attrStatus := "unattributed"
		if ev.ClientKeyHash != "" {
			if ci, ok := identities[ev.ClientKeyHash]; ok {
				clientIdentID = sql.NullString{String: ci.ID, Valid: true}
				if ci.HarnessID != "" {
					harnessID = sql.NullString{String: ci.HarnessID, Valid: true}
				}
				if ci.ProjectID != "" {
					projectID = sql.NullString{String: ci.ProjectID, Valid: true}
				}
				if ci.AgentID != "" {
					agentID = sql.NullString{String: ci.AgentID, Valid: true}
				}
				attrStatus = "explicit"
			}
		}

		var acctNull, subNull sql.NullString
		if acctID != "" {
			acctNull = sql.NullString{String: acctID, Valid: true}
		}
		if resolvedSubID != "" {
			subNull = sql.NullString{String: resolvedSubID, Valid: true}
		}

		safeHeaders := engine.SanitizeSafeHeaders(ev.SafeHeaders)
		headersJSON, _ := json.Marshal(safeHeaders)

		isSubst := 0
		if ev.RequestedAlias != "" && ev.RequestedAlias != ev.ExecutedModel {
			isSubst = 1
		}
		streamInt := 0
		if ev.Stream {
			streamInt = 1
		}
		failedInt := 0
		if ev.Failed {
			failedInt = 1
		}

		var ttftVal sql.NullInt64
		if ev.TTFTMs != nil {
			ttftVal = sql.NullInt64{Int64: *ev.TTFTMs, Valid: true}
		}
		var schedIDVal sql.NullString
		if priced.ScheduleID != nil {
			schedIDVal = sql.NullString{String: *priced.ScheduleID, Valid: true}
		}
		var schedVerVal sql.NullInt64
		if priced.ScheduleVersion != nil {
			schedVerVal = sql.NullInt64{Int64: int64(*priced.ScheduleVersion), Valid: true}
		}
		var schedValAt sql.NullInt64
		if priced.ValidatedAt != nil {
			schedValAt = sql.NullInt64{Int64: *priced.ValidatedAt, Valid: true}
		}
		var freshAtIngest sql.NullInt64
		if sched != nil {
			fVal := int64(0)
			// F04: Record whether the quote was fresh AT INGESTION/PRICING TIME (not wall-clock weeks later!)
			evalRef := now
			if reqAt < now-staleAfter {
				evalRef = reqAt
			}
			if isScheduleFreshAt(sched, evalRef, staleAfter) {
				fVal = 1
			}
			freshAtIngest = sql.NullInt64{Int64: fVal, Valid: true}
		}
		var apiMicrosVal, meteredVal sql.NullInt64
		var evApiMicros, evMeteredMicros int64
		if priced.Micros != nil {
			evApiMicros = *priced.Micros
			apiMicrosVal = sql.NullInt64{Int64: evApiMicros, Valid: true}
			if subBillingMode[resolvedSubID] == "payg_metered" {
				evMeteredMicros = evApiMicros
				meteredVal = sql.NullInt64{Int64: evMeteredMicros, Valid: true}
			}
		}

		var insertedEventID int64
		if s.store.Driver == "sqlite" {
			res, execErr := tx.ExecContext(ctx, insertQ,
				instID, ev.RequestID, ev.TraceID, ev.SelectionID, ev.SessionIDHash,
				reqAt, now, src,
				prov, ev.ExecutorType, acctNull, subNull,
				ev.RequestedAlias, ev.ExecutedModel, ev.ResponseModel, isSubst, effort, tier, streamInt,
				ev.ClientKeyHash, clientIdentID, harnessID, projectID, agentID, attrStatus,
				ev.LatencyMs, ttftVal, failedInt, httpStatus, ev.FailureCategory,
				string(breakdown.Quality), breakdown.InputUncachedTokens, breakdown.CacheReadTokens, breakdown.CacheWrite5mTokens, breakdown.CacheWrite1hTokens,
				breakdown.OutputNonReasonTokens, breakdown.ReasoningTokens, breakdown.UnclassifiedTokens, breakdown.TotalTokens,
				schedIDVal, schedVerVal, priced.PricingSource, priced.MatchReason, schedValAt, freshAtIngest,
				string(priced.Status), priced.Currency, apiMicrosVal, meteredVal, string(headersJSON),
			)
			if execErr != nil {
				return accepted, dedup, rejected, execErr
			}
			rowsAffected, _ := res.RowsAffected()
			if rowsAffected == 0 {
				dedup++
				continue
			}
			insertedEventID, _ = res.LastInsertId()
		} else {
			scanErr := tx.QueryRowContext(ctx, insertQ,
				instID, ev.RequestID, ev.TraceID, ev.SelectionID, ev.SessionIDHash,
				reqAt, now, src,
				prov, ev.ExecutorType, acctNull, subNull,
				ev.RequestedAlias, ev.ExecutedModel, ev.ResponseModel, isSubst, effort, tier, streamInt,
				ev.ClientKeyHash, clientIdentID, harnessID, projectID, agentID, attrStatus,
				ev.LatencyMs, ttftVal, failedInt, httpStatus, ev.FailureCategory,
				string(breakdown.Quality), breakdown.InputUncachedTokens, breakdown.CacheReadTokens, breakdown.CacheWrite5mTokens, breakdown.CacheWrite1hTokens,
				breakdown.OutputNonReasonTokens, breakdown.ReasoningTokens, breakdown.UnclassifiedTokens, breakdown.TotalTokens,
				schedIDVal, schedVerVal, priced.PricingSource, priced.MatchReason, schedValAt, freshAtIngest,
				string(priced.Status), priced.Currency, apiMicrosVal, meteredVal, string(headersJSON),
			).Scan(&insertedEventID)
			if errors.Is(scanErr, sql.ErrNoRows) {
				dedup++
				continue
			}
			if scanErr != nil {
				return accepted, dedup, rejected, scanErr
			}
		}
		accepted++

		// Capture provider-reported quota windows from upstream rate-limit headers
		var srcEvPtr *int64
		if insertedEventID > 0 {
			evIDCopy := insertedEventID
			srcEvPtr = &evIDCopy
		}
		if qErr := s.recordHeaderQuotaSnapshot(ctx, tx, acctID, resolvedSubID, reqAt, srcEvPtr, safeHeaders, httpStatus); qErr != nil {
			return accepted, dedup, rejected, qErr
		}

		// H1.5: Accumulate incremental hourly rollup delta in memory for this tx
		bucket := (reqAt / hourMs) * hourMs
		hKey := harnessID.String
		pKey := projectID.String
		aKey := agentID.String
		cur := priced.Currency
		if cur == "" {
			cur = "USD"
		}
		rKey := fmt.Sprintf("%d|%s|%s|%s|%s|%s|%s|%s|%s|%s", bucket, instID, prov, resolvedSubID, hKey, pKey, aKey, ev.ExecutedModel, attrStatus, cur)
		rd, ok := rollups[rKey]
		if !ok {
			rd = &rollupDelta{
				bucketStart:       bucket,
				proxyInstanceID:   instID,
				providerID:        prov,
				subscriptionID:    resolvedSubID,
				harnessID:         hKey,
				projectID:         pKey,
				agentID:           aKey,
				executedModel:     ev.ExecutedModel,
				attributionStatus: attrStatus,
				currency:          cur,
				latencyHist:       map[int64]int64{},
			}
			rollups[rKey] = rd
		}
		rd.requests++
		if ev.Failed {
			rd.failed++
		} else {
			rd.successes++
		}
		if httpStatus == 429 {
			rd.rateLimited++
		}
		if priced.Status == engine.PricingStatusPriced || priced.Status == engine.PricingStatusFailedZero {
			rd.priced++
		} else {
			rd.unpriced++
		}
		rd.inputUncached += breakdown.InputUncachedTokens
		rd.cacheRead += breakdown.CacheReadTokens
		rd.cacheWrite += breakdown.CacheWrite5mTokens + breakdown.CacheWrite1hTokens
		rd.outputNonReason += breakdown.OutputNonReasonTokens
		rd.reasoning += breakdown.ReasoningTokens
		rd.totalTokens += breakdown.TotalTokens
		rd.apiEquivMicros += evApiMicros
		rd.meteredActualMicros += evMeteredMicros
		rd.latencySumMs += ev.LatencyMs
		rd.latencyHist[engine.LatencyBucketKey(ev.LatencyMs)]++

		broadcasts = append(broadcasts, map[string]any{
			"request_id":         ev.RequestID,
			"requested_at_ms":    reqAt,
			"provider_id":        prov,
			"subscription_id":    resolvedSubID,
			"executed_model":     ev.ExecutedModel,
			"harness_id":         hKey,
			"project_id":         pKey,
			"attribution_status": attrStatus,
			"latency_ms":         ev.LatencyMs,
			"ttft_ms":            ev.TTFTMs,
			"failed":             ev.Failed,
			"http_status":        httpStatus,
			"total_tokens":       breakdown.TotalTokens,
			"pricing_status":     string(priced.Status),
			"api_equiv_micros":   priced.Micros,
		})
	}

	for _, rd := range rollups {
		if rErr := s.upsertRollupDelta(ctx, tx, rd); rErr != nil {
			return 0, dedup, rejected, rErr
		}
	}

	if err := tx.Commit(); err != nil {
		return 0, dedup, rejected, err
	}
	for _, b := range broadcasts {
		s.broadcastSSE(b)
	}
	return accepted, dedup, rejected, nil
}

type summaryFactRow struct {
	bucketStartMs   int64
	dayKey          string
	providerID      string
	subscriptionID  string
	harnessID       string
	projectID       string
	executedModel   string
	attrStatus      string
	currency        string
	requests        int64
	successes       int64
	failed          int64
	rateLimited     int64
	priced          int64
	unpriced        int64
	inputUncached   int64
	cacheRead       int64
	cacheWrite      int64
	outputNonReason int64
	reasoning       int64
	totalTokens     int64
	apiEquivMicros  int64
	meteredMicros   int64
	latencyHist     map[int64]int64
}

// loadSummaryFacts reads ALL activity in [startMs, endMs] WITHOUT any 250,000-row cap!
// Full interior hours are served from usage_rollups_hourly (O(hours), handles 1M+ events seamlessly);
// partial sub-hour boundaries (< 1h at start/end) are read directly from usage_events for millisecond accuracy.
func (s *Server) loadSummaryFacts(ctx context.Context, startMs, endMs int64) ([]summaryFactRow, error) {
	var out []summaryFactRow

	interiorStart := ((startMs + hourMs - 1) / hourMs) * hourMs
	interiorEnd := (endMs / hourMs) * hourMs

	readRawSlice := func(sliceStart, sliceEnd int64) error {
		if sliceEnd <= sliceStart {
			return nil
		}
		rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
			SELECT requested_at, provider_id, COALESCE(subscription_id,''), COALESCE(harness_id,'unattributed'),
			       COALESCE(project_id,'unattributed'), executed_model, attribution_status, COALESCE(api_equiv_currency,'USD'),
			       failed, http_status, pricing_status,
			       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
			       output_non_reason_tokens, reasoning_tokens, total_tokens,
			       COALESCE(api_equiv_micros,0), COALESCE(metered_actual_micros,0), latency_ms
			FROM usage_events
			WHERE requested_at >= ? AND requested_at < ?
		`), sliceStart, sliceEnd)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var (
				reqAt, inU, cR, cW, outNR, reas, totTok, apiM, metM, latMs int64
				prov, sub, hID, pID, mod, attr, cur, prSt                  string
				failedInt, httpSt                                          int
			)
			if err := rows.Scan(&reqAt, &prov, &sub, &hID, &pID, &mod, &attr, &cur,
				&failedInt, &httpSt, &prSt, &inU, &cR, &cW, &outNR, &reas, &totTok, &apiM, &metM, &latMs); err != nil {
				continue
			}
			if hID == "" {
				hID = "unattributed"
			}
			if pID == "" {
				pID = "unattributed"
			}
			f := summaryFactRow{
				bucketStartMs:   reqAt,
				dayKey:          time.UnixMilli(reqAt).UTC().Format("2006-01-02"),
				providerID:      prov,
				subscriptionID:  sub,
				harnessID:       hID,
				projectID:       pID,
				executedModel:   mod,
				attrStatus:      attr,
				currency:        cur,
				requests:        1,
				inputUncached:   inU,
				cacheRead:       cR,
				cacheWrite:      cW,
				outputNonReason: outNR,
				reasoning:       reas,
				totalTokens:     totTok,
				apiEquivMicros:  apiM,
				meteredMicros:   metM,
				latencyHist:     map[int64]int64{engine.LatencyBucketKey(latMs): 1},
			}
			if failedInt != 0 {
				f.failed = 1
			} else {
				f.successes = 1
			}
			if httpSt == 429 {
				f.rateLimited = 1
			}
			if prSt == "priced" || prSt == "failed_zero" {
				f.priced = 1
			} else {
				f.unpriced = 1
			}
			out = append(out, f)
		}
		return nil
	}

	if interiorEnd <= interiorStart {
		// Entire window falls inside a single partial hour; read exact raw slice
		if err := readRawSlice(startMs, endMs+1); err != nil {
			return nil, err
		}
		return out, nil
	}

	// 1. Leading partial hour [startMs, interiorStart)
	if startMs < interiorStart {
		if err := readRawSlice(startMs, interiorStart); err != nil {
			return nil, err
		}
	}

	// 2. All full interior hours from usage_rollups_hourly (ZERO row limit -> handles 1M+ events!)
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT bucket_start, provider_id, subscription_id, harness_id, project_id, executed_model,
		       attribution_status, currency,
		       request_count, success_count, failed_count, rate_limit_count, priced_request_count, unpriced_request_count,
		       input_uncached_tokens, cache_read_tokens, cache_write_tokens,
		       output_non_reason_tokens, reasoning_tokens, total_tokens,
		       api_equiv_micros, metered_actual_micros, latency_hist_json
		FROM usage_rollups_hourly
		WHERE bucket_start >= ? AND bucket_start < ?
	`), interiorStart, interiorEnd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			bucket int64
			f      summaryFactRow
			histJ  string
		)
		if err := rows.Scan(
			&bucket, &f.providerID, &f.subscriptionID, &f.harnessID, &f.projectID, &f.executedModel,
			&f.attrStatus, &f.currency,
			&f.requests, &f.successes, &f.failed, &f.rateLimited, &f.priced, &f.unpriced,
			&f.inputUncached, &f.cacheRead, &f.cacheWrite, &f.outputNonReason, &f.reasoning, &f.totalTokens,
			&f.apiEquivMicros, &f.meteredMicros, &histJ,
		); err != nil {
			continue
		}
		f.bucketStartMs = bucket
		f.dayKey = time.UnixMilli(bucket).UTC().Format("2006-01-02")
		if f.harnessID == "" {
			f.harnessID = "unattributed"
		}
		if f.projectID == "" {
			f.projectID = "unattributed"
		}
		f.latencyHist = map[int64]int64{}
		_ = json.Unmarshal([]byte(histJ), &f.latencyHist)
		out = append(out, f)
	}

	// 3. Trailing partial hour [interiorEnd, endMs]
	if endMs >= interiorEnd {
		if err := readRawSlice(interiorEnd, endMs+1); err != nil {
			return nil, err
		}
	}

	return out, nil
}

// loadWindowCollectionHistory inspects ALL heartbeats in [startMs, endMs] strictly by evidence (F07).
// A healthy collector today NEVER proves completeness for a historical window with zero recorded heartbeats!
func (s *Server) loadWindowCollectionHistory(ctx context.Context, startMs, endMs int64) (historyStatus string, historyComplete bool, historicalDropped int64, historicalRejected int64, hadQueueCollector bool, heartbeatCount int64) {
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT collector_kind, events_dropped, events_rejected
		FROM collector_heartbeats
		WHERE reported_at >= ? AND reported_at <= ?
	`), startMs, endMs)
	if err != nil {
		return "unknown", false, 0, 0, false, 0
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var dropped, rejected int64
		if rows.Scan(&kind, &dropped, &rejected) == nil {
			heartbeatCount++
			if dropped > historicalDropped {
				historicalDropped = dropped
			}
			if rejected > historicalRejected {
				historicalRejected = rejected
			}
			if strings.HasPrefix(kind, "queue_") {
				hadQueueCollector = true
			}
		}
	}
	// F07: Zero heartbeats inside the selected historical window -> strictly "unknown" (never infer from today's heartbeat!)
	if heartbeatCount == 0 {
		return "unknown", false, 0, 0, false, 0
	}
	if historicalDropped > 0 || historicalRejected > 0 || hadQueueCollector {
		return "incomplete", false, historicalDropped, historicalRejected, hadQueueCollector, heartbeatCount
	}
	return "complete", true, 0, 0, false, heartbeatCount
}

type windowPricingProvenance struct {
	RawTotalReqs           int64
	PricedTokens           int64
	UnpricedTokens         int64
	FallbackEstimateReqs   int64
	StaleQuoteReqs         int64
	LegacyBaselineReqs     int64
	OverrideReqs           int64
	PartialUnsupportedReqs int64
}

func (s *Server) loadWindowPricingProvenance(ctx context.Context, startMs, endMs int64, provFilter, subFilter, harnessFilter, projectFilter string) windowPricingProvenance {
	where := []string{"requested_at >= ?", "requested_at <= ?"}
	args := []any{startMs, endMs}
	if provFilter != "" && provFilter != "all" {
		where = append(where, "provider_id = ?")
		args = append(args, provFilter)
	}
	if subFilter != "" && subFilter != "all" {
		where = append(where, "subscription_id = ?")
		args = append(args, subFilter)
	}
	if harnessFilter != "" && harnessFilter != "all" {
		where = append(where, "COALESCE(harness_id,'unattributed') = ?")
		args = append(args, harnessFilter)
	}
	if projectFilter != "" && projectFilter != "all" {
		where = append(where, "COALESCE(project_id,'unattributed') = ?")
		args = append(args, projectFilter)
	}
	staleAfter := s.staleAfterMs()
	var out windowPricingProvenance
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT pricing_status, COALESCE(pricing_source,''), pricing_validated_at, pricing_fresh_at_ingest, ingested_at, total_tokens
		FROM usage_events
		WHERE `+strings.Join(where, " AND ")), args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var status, source string
		var valAt, freshAtIngest sql.NullInt64
		var ingestedAt, tok int64
		if rows.Scan(&status, &source, &valAt, &freshAtIngest, &ingestedAt, &tok) != nil {
			continue
		}
		out.RawTotalReqs++
		if status == "priced" || status == "failed_zero" {
			out.PricedTokens += tok
		} else {
			out.UnpricedTokens += tok
		}
		if status == "partial_unsupported" {
			out.PartialUnsupportedReqs++
		}
		switch source {
		case "openrouter_estimate":
			out.FallbackEstimateReqs++
		case "legacy_seed", "official_vendor_list":
			out.LegacyBaselineReqs++
		case "custom_override":
			out.OverrideReqs++
		}
		// F04: Evaluate whether the quote was fresh AT INGESTION TIME (not vs wall-clock nowMs days/months later!)
		if source != "" && source != "custom_override" && source != "legacy_seed" && source != "official_vendor_list" {
			if freshAtIngest.Valid {
				if freshAtIngest.Int64 == 0 {
					out.StaleQuoteReqs++
				}
			} else if !valAt.Valid || (ingestedAt-valAt.Int64 > staleAfter) {
				out.StaleQuoteReqs++
			}
		}
	}
	return out
}

func floorUTCDayMs(tsMs int64) int64 {
	t := time.UnixMilli(tsMs).UTC()
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC).UnixMilli()
}

// loadPostedChargesByDay loads confirmed itemized charges posted on their charged_at UTC day within [startMs, endMs].
func (s *Server) loadPostedChargesByDay(ctx context.Context, startMs, endMs int64, provFilter, subFilter string) map[string]map[string]int64 {
	out := map[string]map[string]int64{}
	where := []string{"sc.provenance = 'confirmed'", "sc.charged_at >= ?", "sc.charged_at <= ?"}
	args := []any{startMs, endMs}
	if provFilter != "" && provFilter != "all" {
		where = append(where, "sub.provider_id = ?")
		args = append(args, provFilter)
	}
	if subFilter != "" && subFilter != "all" {
		where = append(where, "bp.subscription_id = ?")
		args = append(args, subFilter)
	}
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT sc.charged_at, sc.currency, sc.amount_micros
		FROM subscription_charges sc
		INNER JOIN billing_periods bp ON bp.id = sc.billing_period_id
		INNER JOIN subscriptions sub ON sub.id = bp.subscription_id
		WHERE `+strings.Join(where, " AND ")), args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var chargedAt, amt int64
		var cur string
		if rows.Scan(&chargedAt, &cur, &amt) == nil {
			dk := time.UnixMilli(chargedAt).UTC().Format("2006-01-02")
			if cur == "" {
				cur = "USD"
			}
			if out[dk] == nil {
				out[dk] = map[string]int64{}
			}
			out[dk][cur] += amt
		}
	}
	return out
}

// handleSummary implements Milestone H1 / UX-02.1:
//   - Zero silent 250k truncation (backed by incremental usage_rollups_hourly)
//   - Calendar-accurate Billing Period Ledger (billing_periods + subscription_charges + activated/cancelled dates)
//   - ALLOCATE BEFORE FILTERING: allocates every subscription across ALL consumers using each
//     subscription's own allocation_method default (unless explicitly overridden), THEN slices by
//     harness_id / project_id / provider_id / subscription_id!
//   - Currency-aware totals, true provider P95 from histograms, live quota snapshots & collection completeness.
func (s *Server) handleSummary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := s.nowMs()
	startMs := parseInt64Query(r, "start_ms", now-30*24*3600*1000)
	endMs := parseInt64Query(r, "end_ms", now)
	if endMs <= startMs {
		endMs = startMs + 24*3600*1000
	}
	provFilter := strings.TrimSpace(r.URL.Query().Get("provider_id"))
	subFilter := strings.TrimSpace(r.URL.Query().Get("subscription_id"))
	harnessFilter := strings.TrimSpace(r.URL.Query().Get("harness_id"))
	projectFilter := strings.TrimSpace(r.URL.Query().Get("project_id"))
	allocOverride := strings.TrimSpace(r.URL.Query().Get("allocation_method"))
	if allocOverride == "subscription_default" {
		allocOverride = ""
	}

	subs := s.loadSubscriptions(ctx, true) // Include archived subs so historical windows remain intact!
	periodsBySub := s.loadBillingPeriodsBySubscription(ctx)
	quotasBySub := s.loadLatestQuotasBySubscription(ctx)
	facts, err := s.loadSummaryFacts(ctx, startMs, endMs)
	if err != nil {
		internalError(w, "load summary facts", err)
		return
	}

	// --- PHASE A: UNFILTERED PER-BILLING-PERIOD ALLOCATION AT JOINT (HARNESS, PROJECT) LEVEL ---
	// Enforces:
	//   1. Temporal consistency: Jan + Feb == Jan..Feb for every subscription, harness, and project (P0.4)
	//   2. Attribution consistency: filtering by harness and/or project preserves original allocated cost (H1.3 + P1)
	//   3. Zero-residual Hamilton reconciliation within every billing period slice
	type hpKey struct {
		harness string
		project string
	}
	type subHarnessModelStat struct {
		requests       int64
		tokens         int64
		apiEquivMicros int64
	}
	type subPeriodAlloc struct {
		periodStartMs       int64
		periodEndMs         int64
		totalActualMicros   int64
		matchedActualMicros int64
		isPaygEstimated     bool
	}
	type subLedger struct {
		dto                    SubscriptionDTO
		exp                    engine.SubscriptionExpenditureBreakdown
		allocMethodUsed        string
		hpAllocatedMicros      map[hpKey]int64
		hpConfirmedMicros      map[hpKey]int64
		hpConfiguredMicros     map[hpKey]int64
		hpEstimatedPaygMicros  map[hpKey]int64
		hpTokens               map[hpKey]int64
		hpRequests             map[hpKey]int64
		hpApiEquiv             map[hpKey]int64
		hpModels               map[hpKey]map[string]*subHarnessModelStat
		harnessAllocatedMicros map[string]int64
		harnessApiEquiv        map[string]int64
		harnessTokens          map[string]int64
		harnessRequests        map[string]int64
		harnessModels          map[string]map[string]*subHarnessModelStat
		projectAllocatedMicros map[string]int64
		periodAllocs           []subPeriodAlloc
		unallocatedMicros      int64
		unfilteredReqs         int64
		unfilteredFailed       int64
		unfilteredTokens       int64
		unfilteredApiEquiv     int64
		unfilteredUnpriced     int64
		filteredReqs           int64
		filteredFailed         int64
		filteredTokens         int64
		filteredApiEquiv       int64
		filteredUnpriced       int64
		unfilteredApiCur       map[string]int64
		filteredApiCur         map[string]int64
		allocationStatus       string // "finalised" | "provisional"
	}

	// Group facts by subscription_id for O(1) lookup per billing period slice
	factsBySub := map[string][]summaryFactRow{}
	for _, f := range facts {
		if f.subscriptionID != "" {
			factsBySub[f.subscriptionID] = append(factsBySub[f.subscriptionID], f)
		}
	}

	ledgers := make(map[string]*subLedger, len(subs))
	var fleetActualMicros, fleetAllocatedMicros, fleetUnallocatedMicros int64
	currencyTotals := map[string]map[string]int64{}
	addCurrency := func(cur, field string, amt int64) {
		if cur == "" {
			cur = "USD"
		}
		if currencyTotals[cur] == nil {
			currencyTotals[cur] = map[string]int64{}
		}
		currencyTotals[cur][field] += amt
	}

	for _, sub := range subs {
		method := sub.AllocationMethod
		if method == "" {
			method = "api_equivalent"
		}
		if allocOverride != "" {
			method = allocOverride
		}
		spec := engine.SubscriptionBillingSpec{
			ID:               sub.ID,
			BillingMode:      sub.BillingMode,
			Currency:         sub.Currency,
			RecurringMicros:  sub.MonthlyFeeMicros,
			BillingFrequency: sub.BillingFrequency,
			BillingAnchorDay: sub.BillingAnchorDay,
			ActivatedAtMs:    sub.ActivatedAtMs,
			CancelledAtMs:    sub.CancelledAtMs,
			CostProvenance:   sub.CostProvenance,
		}
		slices := engine.ResolveSubscriptionPeriodSlices(spec, periodsBySub[sub.ID], startMs, endMs)
		subFacts := factsBySub[sub.ID]

		sl := &subLedger{
			dto:                    sub,
			exp:                    engine.SubscriptionExpenditureBreakdown{Currency: sub.Currency},
			allocMethodUsed:        method,
			hpAllocatedMicros:      map[hpKey]int64{},
			hpConfirmedMicros:      map[hpKey]int64{},
			hpConfiguredMicros:     map[hpKey]int64{},
			hpEstimatedPaygMicros:  map[hpKey]int64{},
			hpTokens:               map[hpKey]int64{},
			hpRequests:             map[hpKey]int64{},
			hpApiEquiv:             map[hpKey]int64{},
			hpModels:               map[hpKey]map[string]*subHarnessModelStat{},
			harnessAllocatedMicros: map[string]int64{},
			harnessApiEquiv:        map[string]int64{},
			harnessTokens:          map[string]int64{},
			harnessRequests:        map[string]int64{},
			harnessModels:          map[string]map[string]*subHarnessModelStat{},
			projectAllocatedMicros: map[string]int64{},
			unfilteredApiCur:       map[string]int64{},
			filteredApiCur:         map[string]int64{},
			allocationStatus:       "finalised",
		}
		if sl.exp.Currency == "" {
			sl.exp.Currency = "USD"
		}
		if len(slices) == 0 {
			sl.allocationStatus = "provisional"
		}

		// Accumulate unfiltered subscription traffic stats across window AND exact joint (harness, project) stats
		for _, f := range subFacts {
			sl.unfilteredReqs += f.requests
			sl.unfilteredFailed += f.failed
			sl.unfilteredTokens += f.totalTokens
			sl.unfilteredApiEquiv += f.apiEquivMicros
			sl.unfilteredUnpriced += f.unpriced
			fCur := f.currency
			if fCur == "" {
				fCur = "USD"
			}
			if f.apiEquivMicros > 0 {
				sl.unfilteredApiCur[fCur] += f.apiEquivMicros
			}
			k := hpKey{harness: f.harnessID, project: f.projectID}
			sl.hpTokens[k] += f.totalTokens
			sl.hpRequests[k] += f.requests
			sl.hpApiEquiv[k] += f.apiEquivMicros
			sl.harnessApiEquiv[f.harnessID] += f.apiEquivMicros
			sl.harnessTokens[f.harnessID] += f.totalTokens
			sl.harnessRequests[f.harnessID] += f.requests
			if f.executedModel != "" {
				hm := sl.harnessModels[f.harnessID]
				if hm == nil {
					hm = map[string]*subHarnessModelStat{}
					sl.harnessModels[f.harnessID] = hm
				}
				ms := hm[f.executedModel]
				if ms == nil {
					ms = &subHarnessModelStat{}
					hm[f.executedModel] = ms
				}
				ms.requests += f.requests
				ms.tokens += f.totalTokens
				ms.apiEquivMicros += f.apiEquivMicros

				hpm := sl.hpModels[k]
				if hpm == nil {
					hpm = map[string]*subHarnessModelStat{}
					sl.hpModels[k] = hpm
				}
				pms := hpm[f.executedModel]
				if pms == nil {
					pms = &subHarnessModelStat{}
					hpm[f.executedModel] = pms
				}
				pms.requests += f.requests
				pms.tokens += f.totalTokens
				pms.apiEquivMicros += f.apiEquivMicros
			}
		}

		// Allocate independently INSIDE EACH BILLING PERIOD SLICE!
		for _, pSlice := range slices {
			if !pSlice.IsFinalised {
				sl.allocationStatus = "provisional"
			}
			hpWeights := map[hpKey]int64{}
			var sliceEstimatedPayg int64
			for _, f := range subFacts {
				if f.bucketStartMs < pSlice.PeriodStartMs || f.bucketStartMs >= pSlice.PeriodEndMs {
					continue
				}
				// P1.2 fix: Only estimate PAYG when NO confirmed invoice exists (distinguishes confirmed $0 invoice from missing!)
				if sub.BillingMode == "payg_metered" && !pSlice.HasConfirmedInvoice {
					sliceEstimatedPayg += f.apiEquivMicros
				}
				var w int64
				switch sl.allocMethodUsed {
				case "tokens":
					w = f.totalTokens
				case "requests":
					w = f.successes
				default:
					w = f.apiEquivMicros
				}
				if w > 0 {
					hpWeights[hpKey{harness: f.harnessID, project: f.projectID}] += w
				}
			}

			if sub.BillingMode == "payg_metered" && !pSlice.HasConfirmedInvoice {
				pSlice.EstimatedPaygMicros = sliceEstimatedPayg
				pSlice.TotalActualMicros = pSlice.ConfirmedMicros + pSlice.EstimatedPaygMicros
			}

			sl.exp.ConfirmedMicros += pSlice.ConfirmedMicros
			sl.exp.ConfiguredRecurringMicros += pSlice.ConfiguredRecurringMicros
			sl.exp.MeteredPaygMicros += pSlice.EstimatedPaygMicros
			sl.exp.TotalActualMicros += pSlice.TotalActualMicros

			pAlloc := subPeriodAlloc{
				periodStartMs:     pSlice.PeriodStartMs,
				periodEndMs:       pSlice.PeriodEndMs,
				totalActualMicros: pSlice.TotalActualMicros,
				isPaygEstimated:   sub.BillingMode == "payg_metered" && !pSlice.HasConfirmedInvoice,
			}

			if len(hpWeights) == 0 {
				sl.unallocatedMicros += pSlice.TotalActualMicros
				sl.periodAllocs = append(sl.periodAllocs, pAlloc)
				continue
			}

			// Allocate confirmed, configured_recurring, and estimated_payg separately via Hamilton
			// so exact provenance totals remain consistent under any consumer filter!
			inputs := make([]engine.AllocationInput, 0, len(hpWeights))
			keyLookup := make(map[string]hpKey, len(hpWeights))
			for k, w := range hpWeights {
				sk := k.harness + "\x00" + k.project
				keyLookup[sk] = k
				inputs = append(inputs, engine.AllocationInput{Key: sk, Weight: w})
			}

			matchesConsumer := func(k hpKey) bool {
				if harnessFilter != "" && harnessFilter != "all" && k.harness != harnessFilter {
					return false
				}
				if projectFilter != "" && projectFilter != "all" && k.project != projectFilter {
					return false
				}
				return true
			}

			for _, a := range engine.AllocateHamilton(pSlice.ConfirmedMicros, inputs) {
				k := keyLookup[a.Key]
				sl.hpConfirmedMicros[k] += a.AllocatedMicros
				sl.hpAllocatedMicros[k] += a.AllocatedMicros
				sl.harnessAllocatedMicros[k.harness] += a.AllocatedMicros
				sl.projectAllocatedMicros[k.project] += a.AllocatedMicros
				if matchesConsumer(k) {
					pAlloc.matchedActualMicros += a.AllocatedMicros
				}
			}
			for _, a := range engine.AllocateHamilton(pSlice.ConfiguredRecurringMicros, inputs) {
				k := keyLookup[a.Key]
				sl.hpConfiguredMicros[k] += a.AllocatedMicros
				sl.hpAllocatedMicros[k] += a.AllocatedMicros
				sl.harnessAllocatedMicros[k.harness] += a.AllocatedMicros
				sl.projectAllocatedMicros[k.project] += a.AllocatedMicros
				if matchesConsumer(k) {
					pAlloc.matchedActualMicros += a.AllocatedMicros
				}
			}
			for _, a := range engine.AllocateHamilton(pSlice.EstimatedPaygMicros, inputs) {
				k := keyLookup[a.Key]
				sl.hpEstimatedPaygMicros[k] += a.AllocatedMicros
				sl.hpAllocatedMicros[k] += a.AllocatedMicros
				sl.harnessAllocatedMicros[k.harness] += a.AllocatedMicros
				sl.projectAllocatedMicros[k.project] += a.AllocatedMicros
				if matchesConsumer(k) {
					pAlloc.matchedActualMicros += a.AllocatedMicros
				}
			}
			sl.periodAllocs = append(sl.periodAllocs, pAlloc)
		}

		ledgers[sub.ID] = sl

		subMatchesScope := (provFilter == "" || provFilter == "all" || sl.dto.ProviderID == provFilter) &&
			(subFilter == "" || subFilter == "all" || sl.dto.ID == subFilter)
		if subMatchesScope {
			fleetActualMicros += sl.exp.TotalActualMicros
			fleetUnallocatedMicros += sl.unallocatedMicros
			var subAllocSum int64
			for _, amt := range sl.hpAllocatedMicros {
				fleetAllocatedMicros += amt
				subAllocSum += amt
			}
			addCurrency(sl.dto.Currency, "fleet_actual_spend_micros", sl.exp.TotalActualMicros)
			addCurrency(sl.dto.Currency, "allocated_micros", subAllocSum)
			addCurrency(sl.dto.Currency, "unallocated_micros", sl.unallocatedMicros)
		}
	}

	// --- PHASE B: APPLY REPORTING FILTERS WITHOUT RE-ALLOCATING SUBSCRIPTIONS ---
	type dayAgg struct {
		Date                   string           `json:"date"`
		Requests               int64            `json:"requests"`
		Failed                 int64            `json:"failed"`
		RateLimited            int64            `json:"rate_limited"`
		InputUncachedTokens    int64            `json:"input_uncached_tokens"`
		CacheReadTokens        int64            `json:"cache_read_tokens"`
		CacheWriteTokens       int64            `json:"cache_write_tokens"`
		OutputNonReasonTokens  int64            `json:"output_non_reason_tokens"`
		ReasoningTokens        int64            `json:"reasoning_tokens"`
		CachedTokens           int64            `json:"cached_tokens"`
		TotalTokens            int64            `json:"total_tokens"`
		APIEquivMicros         int64            `json:"api_equiv_micros"`
		ActualSpendMicros      *int64           `json:"actual_spend_micros"`
		ActualSpendByCurrency  map[string]int64 `json:"actual_spend_by_currency,omitempty"`
		AccruedSpendByCurrency map[string]int64 `json:"accrued_spend_by_currency,omitempty"`
		MeteredSpendByCurrency map[string]int64 `json:"metered_spend_by_currency,omitempty"`
		PostedInvoiceByCurrency map[string]int64 `json:"posted_invoice_by_currency,omitempty"`
	}
	type subHarnessModelSlice struct {
		ModelID        string `json:"model_id"`
		Requests       int64  `json:"requests"`
		Tokens         int64  `json:"tokens"`
		APIEquivMicros int64  `json:"api_equiv_micros"`
	}
	type subHarnessSlice struct {
		HarnessID       string                 `json:"harness_id"`
		AllocatedMicros int64                  `json:"allocated_micros"`
		APIEquivMicros  int64                  `json:"api_equiv_micros"`
		Tokens          int64                  `json:"tokens"`
		Requests        int64                  `json:"requests"`
		SharePct        float64                `json:"share_pct"`
		Models          []subHarnessModelSlice `json:"models,omitempty"`
	}
	type subAgg struct {
		ID                              string             `json:"id"`
		Name                            string             `json:"name"`
		ProviderID                      string             `json:"provider_id"`
		PlanName                        string             `json:"plan_name"`
		BillingMode                     string             `json:"billing_mode"`
		Currency                        string             `json:"currency"`
		APIEquivCurrency                string             `json:"api_equiv_currency"`
		CurrencyMismatch                bool               `json:"currency_mismatch"`
		CostProvenance                  string             `json:"cost_provenance"`
		AllocationMethodUsed            string             `json:"allocation_method_used"`
		AllocationStatus                string             `json:"allocation_status"` // "finalised" | "provisional"
		ConfirmedSpendMicros            int64              `json:"confirmed_spend_micros"`
		ConfiguredRecurringMicros       int64              `json:"configured_recurring_micros"`
		MeteredPaygMicros               int64              `json:"metered_payg_micros"`
		ProratedFeeMicros               int64              `json:"prorated_fee_micros"`
		UnallocatedMicros               int64              `json:"unallocated_micros"`
		APIEquivMicros                  int64              `json:"api_equiv_micros"`
		NetSavingsMicros                *int64             `json:"net_savings_micros"`
		BreakEvenRatio                  *float64           `json:"break_even_ratio"`
		Requests                        int64              `json:"requests"`
		Failed                          int64              `json:"failed"`
		TotalTokens                     int64              `json:"total_tokens"`
		UnpricedRequests                int64              `json:"unpriced_requests"`
		SubscriptionActualSpendMicros   int64              `json:"subscription_actual_spend_micros"`
		SubscriptionUnallocatedMicros   int64              `json:"subscription_unallocated_micros"`
		SubscriptionAPIEquivMicros      int64              `json:"subscription_api_equiv_micros"`
		SubscriptionTotalRequests       int64              `json:"subscription_total_requests"`
		SubscriptionTotalTokens         int64              `json:"subscription_total_tokens"`
		Underutilized                   bool               `json:"underutilized"`
		HarnessAllocations              []subHarnessSlice  `json:"harness_allocations"`
		QuotaSnapshots                  []QuotaSnapshotDTO `json:"quota_snapshots"`
	}
	type harnessAgg struct {
		HarnessID        string                      `json:"harness_id"`
		Currency         string                      `json:"currency"`
		MixedCurrencies  bool                        `json:"mixed_currencies"`
		Requests         int64                       `json:"requests"`
		Failed           int64                       `json:"failed"`
		TotalTokens      int64                       `json:"total_tokens"`
		CacheReadTokens  int64                       `json:"cache_read_tokens"`
		InputTotalTokens int64                       `json:"input_total_tokens"`
		CacheHitPct      float64                     `json:"cache_hit_pct"`
		APIEquivMicros   *int64                      `json:"api_equiv_micros"`
		AllocatedMicros  *int64                      `json:"allocated_micros"`
		NetSavingsMicros *int64                      `json:"net_savings_micros"`
		ShareBasisPoints *int                        `json:"share_basis_points"`
		CurrencyTotals   map[string]map[string]int64 `json:"currency_totals,omitempty"`
		rawAPIEquiv      int64
		rawAllocated     int64
		allocByCur       map[string]int64
		apiEquivByCur    map[string]int64
	}
	type projectAgg struct {
		ProjectID       string                      `json:"project_id"`
		Currency        string                      `json:"currency"`
		MixedCurrencies bool                        `json:"mixed_currencies"`
		Requests        int64                       `json:"requests"`
		TotalTokens     int64                       `json:"total_tokens"`
		APIEquivMicros  *int64                      `json:"api_equiv_micros"`
		AllocatedMicros *int64                      `json:"allocated_micros"`
		CurrencyTotals  map[string]map[string]int64 `json:"currency_totals,omitempty"`
		rawAPIEquiv     int64
		rawAllocated    int64
		allocByCur      map[string]int64
		apiEquivByCur   map[string]int64
	}
	type providerAgg struct {
		ProviderID     string          `json:"provider_id"`
		Requests       int64           `json:"requests"`
		Failed         int64           `json:"failed"`
		TotalTokens    int64           `json:"total_tokens"`
		APIEquivMicros int64           `json:"api_equiv_micros"`
		P50LatencyMs   int64           `json:"p50_latency_ms"`
		P95LatencyMs   int64           `json:"p95_latency_ms"`
		Hist           map[int64]int64 `json:"-"`
	}
	type modelAgg struct {
		ProviderID     string          `json:"provider_id"`
		ModelID        string          `json:"model_id"`
		Requests       int64           `json:"requests"`
		Failed         int64           `json:"failed"`
		TotalTokens    int64           `json:"total_tokens"`
		CacheRead      int64           `json:"cache_read_tokens"`
		InputTotal     int64           `json:"input_total_tokens"`
		Reasoning      int64           `json:"reasoning_tokens"`
		APIEquivMicros int64           `json:"api_equiv_micros"`
		Unpriced       int64           `json:"unpriced_requests"`
		P50LatencyMs   int64           `json:"p50_latency_ms"`
		P95LatencyMs   int64           `json:"p95_latency_ms"`
		CacheHitPct    float64         `json:"cache_hit_pct"`
		Hist           map[int64]int64 `json:"-"`
	}

	var (
		totalReqs, failedReqs, rateLimitReqs, pricedReqs, unpricedReqs, attrReqs int64
		inUncached, cacheRead, cacheWrite, outNonReason, reasoning, totalTokens  int64
		totalAPIEquiv                                                            int64
		overallHist                                                              = map[int64]int64{}
	)

	days := map[string]*dayAgg{}
	harnessStats := map[string]*harnessAgg{}
	projectStats := map[string]*projectAgg{}
	providerStats := map[string]*providerAgg{}
	modelStats := map[string]*modelAgg{}

	consumerFiltered := (harnessFilter != "" && harnessFilter != "all") || (projectFilter != "" && projectFilter != "all")

	for _, f := range facts {
		if provFilter != "" && provFilter != "all" && f.providerID != provFilter {
			continue
		}
		if subFilter != "" && subFilter != "all" && f.subscriptionID != subFilter {
			continue
		}
		if harnessFilter != "" && harnessFilter != "all" && f.harnessID != harnessFilter {
			continue
		}
		if projectFilter != "" && projectFilter != "all" && f.projectID != projectFilter {
			continue
		}

		totalReqs += f.requests
		failedReqs += f.failed
		rateLimitReqs += f.rateLimited
		pricedReqs += f.priced
		unpricedReqs += f.unpriced
		if f.attrStatus == "explicit" || f.attrStatus == "reliably_detected" {
			attrReqs += f.requests
		}
		inUncached += f.inputUncached
		cacheRead += f.cacheRead
		cacheWrite += f.cacheWrite
		outNonReason += f.outputNonReason
		reasoning += f.reasoning
		totalTokens += f.totalTokens
		totalAPIEquiv += f.apiEquivMicros
		addCurrency(f.currency, "api_equiv_micros", f.apiEquivMicros)
		if f.subscriptionID != "" {
			if sl, ok := ledgers[f.subscriptionID]; ok {
				sl.filteredReqs += f.requests
				sl.filteredFailed += f.failed
				sl.filteredTokens += f.totalTokens
				sl.filteredApiEquiv += f.apiEquivMicros
				sl.filteredUnpriced += f.unpriced
				fc := f.currency
				if fc == "" {
					fc = "USD"
				}
				if f.apiEquivMicros > 0 {
					sl.filteredApiCur[fc] += f.apiEquivMicros
				}
			}
		}
		for b, c := range f.latencyHist {
			overallHist[b] += c
		}

		d, ok := days[f.dayKey]
		if !ok {
			d = &dayAgg{Date: f.dayKey}
			days[f.dayKey] = d
		}
		d.Requests += f.requests
		d.Failed += f.failed
		d.RateLimited += f.rateLimited
		d.InputUncachedTokens += f.inputUncached
		d.CacheReadTokens += f.cacheRead
		d.CacheWriteTokens += f.cacheWrite
		d.OutputNonReasonTokens += f.outputNonReason
		d.ReasoningTokens += f.reasoning
		d.CachedTokens += f.cacheRead
		d.TotalTokens += f.totalTokens
		d.APIEquivMicros += f.apiEquivMicros

		h, ok := harnessStats[f.harnessID]
		if !ok {
			h = &harnessAgg{
				HarnessID:     f.harnessID,
				allocByCur:    map[string]int64{},
				apiEquivByCur: map[string]int64{},
			}
			harnessStats[f.harnessID] = h
		}
		h.Requests += f.requests
		h.Failed += f.failed
		h.TotalTokens += f.totalTokens
		h.CacheReadTokens += f.cacheRead
		h.InputTotalTokens += f.inputUncached + f.cacheRead
		h.rawAPIEquiv += f.apiEquivMicros
		fCur := f.currency
		if fCur == "" {
			fCur = "USD"
		}
		if f.apiEquivMicros != 0 {
			h.apiEquivByCur[fCur] += f.apiEquivMicros
		}

		p, ok := projectStats[f.projectID]
		if !ok {
			p = &projectAgg{
				ProjectID:     f.projectID,
				allocByCur:    map[string]int64{},
				apiEquivByCur: map[string]int64{},
			}
			projectStats[f.projectID] = p
		}
		p.Requests += f.requests
		p.TotalTokens += f.totalTokens
		p.rawAPIEquiv += f.apiEquivMicros
		if f.apiEquivMicros != 0 {
			p.apiEquivByCur[fCur] += f.apiEquivMicros
		}

		pa, ok := providerStats[f.providerID]
		if !ok {
			pa = &providerAgg{ProviderID: f.providerID, Hist: map[int64]int64{}}
			providerStats[f.providerID] = pa
		}
		pa.Requests += f.requests
		pa.Failed += f.failed
		pa.TotalTokens += f.totalTokens
		pa.APIEquivMicros += f.apiEquivMicros
		for b, c := range f.latencyHist {
			pa.Hist[b] += c
		}

		mk := f.providerID + "/" + f.executedModel
		m, ok := modelStats[mk]
		if !ok {
			m = &modelAgg{ProviderID: f.providerID, ModelID: f.executedModel, Hist: map[int64]int64{}}
			modelStats[mk] = m
		}
		m.Requests += f.requests
		m.Failed += f.failed
		m.TotalTokens += f.totalTokens
		m.CacheRead += f.cacheRead
		m.InputTotal += f.inputUncached + f.cacheRead
		m.Reasoning += f.reasoning
		m.APIEquivMicros += f.apiEquivMicros
		m.Unpriced += f.unpriced
		for b, c := range f.latencyHist {
			m.Hist[b] += c
		}
	}

	// Track calendar-accurate daily actual expenditure by currency and provenance (exact UTC ms overlap, NO 400-day cap!)
	dayActualByCur := map[string]map[string]int64{}
	dayAccruedByCur := map[string]map[string]int64{}
	dayMeteredByCur := map[string]map[string]int64{}
	dayPostedByCur := s.loadPostedChargesByDay(ctx, startMs, endMs, provFilter, subFilter)
	addDayActual := func(dayKey, cur, kind string, amt int64) {
		if amt == 0 {
			return
		}
		if cur == "" {
			cur = "USD"
		}
		if dayActualByCur[dayKey] == nil {
			dayActualByCur[dayKey] = map[string]int64{}
		}
		dayActualByCur[dayKey][cur] += amt
		if kind == "metered" {
			if dayMeteredByCur[dayKey] == nil {
				dayMeteredByCur[dayKey] = map[string]int64{}
			}
			dayMeteredByCur[dayKey][cur] += amt
		} else {
			if dayAccruedByCur[dayKey] == nil {
				dayAccruedByCur[dayKey] = map[string]int64{}
			}
			dayAccruedByCur[dayKey][cur] += amt
		}
		if _, exists := days[dayKey]; !exists {
			days[dayKey] = &dayAgg{Date: dayKey}
		}
	}
	for dk := range dayPostedByCur {
		if _, exists := days[dk]; !exists {
			days[dk] = &dayAgg{Date: dk}
		}
	}

	// Precompute evidence-based collection history & ingestion-time pricing provenance (F04 & F07)
	_, compPct, latestCollectorStatus := s.loadCollectorHealth(ctx)
	collectionHistoryStatus, collectionHistoryComplete, historicalDropped, historicalRejected, hadQueueCollector, _ := s.loadWindowCollectionHistory(ctx, startMs, endMs)
	finRepStatus := collectionHistoryStatus
	if collectionHistoryStatus == "complete" && latestCollectorStatus != "complete" {
		finRepStatus = latestCollectorStatus
	} else if !collectionHistoryComplete && (historicalDropped > 0 || historicalRejected > 0 || hadQueueCollector) {
		finRepStatus = "incomplete"
	}
	backfill := s.GetRollupBackfillStatus(ctx)
	if backfill.Status != "complete" {
		finRepStatus = "migrating"
	}
	pricingProv := s.loadWindowPricingProvenance(ctx, startMs, endMs, provFilter, subFilter, harnessFilter, projectFilter)

	// Attach pre-computed (unfiltered!) allocations onto filtered harnesses, projects, and subscriptions
	var (
		displayActualMicros     int64
		displayConfirmedMicros  int64
		displayConfiguredMicros int64
		displayMeteredMicros    int64
		filteredAllocatedMicros int64
	)

	// Track per-currency scoped reconciliation independently from fleet reconciliation
	scopedActualByCur := map[string]int64{}
	scopedAllocatedByCur := map[string]int64{}
	scopedUnallocatedByCur := map[string]int64{}
	currencyHasMismatch := map[string]bool{}

	int64Ptr := func(v int64) *int64 { x := v; return &x }
	intPtr := func(v int) *int { x := v; return &x }
	float64Ptr := func(v float64) *float64 { x := v; return &x }

	subList := make([]*subAgg, 0, len(ledgers))
	for _, sl := range ledgers {
		if provFilter != "" && provFilter != "all" && sl.dto.ProviderID != provFilter {
			continue
		}
		if subFilter != "" && subFilter != "all" && sl.dto.ID != subFilter {
			continue
		}

		subCur := sl.dto.Currency
		if subCur == "" {
			subCur = "USD"
		}

		// Populate harness & project allocated cost AND scoped per-harness matrix cells from exact (harness, project) intersection!
		var matchedSubActual, matchedSubConfirmed, matchedSubConfigured, matchedSubPayg int64
		scopedHAlloc := map[string]int64{}
		scopedHApiEquiv := map[string]int64{}
		scopedHTokens := map[string]int64{}
		scopedHReqs := map[string]int64{}
		scopedHModels := map[string]map[string]*subHarnessModelStat{}
		seenHP := map[hpKey]struct{}{}
		for k := range sl.hpAllocatedMicros {
			seenHP[k] = struct{}{}
		}
		for k := range sl.hpTokens {
			seenHP[k] = struct{}{}
		}
		for k := range sl.hpRequests {
			seenHP[k] = struct{}{}
		}

		for k := range seenHP {
			if harnessFilter != "" && harnessFilter != "all" && k.harness != harnessFilter {
				continue
			}
			if projectFilter != "" && projectFilter != "all" && k.project != projectFilter {
				continue
			}
			allocAmt := sl.hpAllocatedMicros[k]
			if allocAmt != 0 {
				if hs, ok := harnessStats[k.harness]; ok {
					hs.rawAllocated += allocAmt
					hs.allocByCur[subCur] += allocAmt
				}
				if ps, ok := projectStats[k.project]; ok {
					ps.rawAllocated += allocAmt
					ps.allocByCur[subCur] += allocAmt
				}
				filteredAllocatedMicros += allocAmt
				matchedSubActual += allocAmt
				matchedSubConfirmed += sl.hpConfirmedMicros[k]
				matchedSubConfigured += sl.hpConfiguredMicros[k]
				matchedSubPayg += sl.hpEstimatedPaygMicros[k]
			}
			scopedHAlloc[k.harness] += allocAmt
			scopedHApiEquiv[k.harness] += sl.hpApiEquiv[k]
			scopedHTokens[k.harness] += sl.hpTokens[k]
			scopedHReqs[k.harness] += sl.hpRequests[k]
			if hpm := sl.hpModels[k]; len(hpm) > 0 {
				if scopedHModels[k.harness] == nil {
					scopedHModels[k.harness] = map[string]*subHarnessModelStat{}
				}
				for mid, ms := range hpm {
					dst := scopedHModels[k.harness][mid]
					if dst == nil {
						dst = &subHarnessModelStat{}
						scopedHModels[k.harness][mid] = dst
					}
					dst.requests += ms.requests
					dst.tokens += ms.tokens
					dst.apiEquivMicros += ms.apiEquivMicros
				}
			}
		}

		seenSubHarnesses := map[string]struct{}{}
		for hk := range scopedHAlloc {
			seenSubHarnesses[hk] = struct{}{}
		}
		for hk := range scopedHTokens {
			seenSubHarnesses[hk] = struct{}{}
		}
		for hk := range scopedHReqs {
			seenSubHarnesses[hk] = struct{}{}
		}

		slices := make([]subHarnessSlice, 0, len(seenSubHarnesses))
		for hk := range seenSubHarnesses {
			allocAmt := scopedHAlloc[hk]
			if allocAmt == 0 && scopedHTokens[hk] == 0 && scopedHReqs[hk] == 0 {
				continue
			}
			sharePct := 0.0
			if sl.exp.TotalActualMicros > 0 {
				sharePct = math.Round(float64(allocAmt)*1000.0/float64(sl.exp.TotalActualMicros)) / 10.0
			}
			var modelSlices []subHarnessModelSlice
			if hm := scopedHModels[hk]; len(hm) > 0 {
				modelSlices = make([]subHarnessModelSlice, 0, len(hm))
				for mid, ms := range hm {
					modelSlices = append(modelSlices, subHarnessModelSlice{
						ModelID:        mid,
						Requests:       ms.requests,
						Tokens:         ms.tokens,
						APIEquivMicros: ms.apiEquivMicros,
					})
				}
				sort.Slice(modelSlices, func(i, j int) bool {
					if modelSlices[i].APIEquivMicros != modelSlices[j].APIEquivMicros {
						return modelSlices[i].APIEquivMicros > modelSlices[j].APIEquivMicros
					}
					return modelSlices[i].Tokens > modelSlices[j].Tokens
				})
				if len(modelSlices) > 8 {
					modelSlices = modelSlices[:8]
				}
			}
			slices = append(slices, subHarnessSlice{
				HarnessID:       hk,
				AllocatedMicros: allocAmt,
				APIEquivMicros:  scopedHApiEquiv[hk],
				Tokens:          scopedHTokens[hk],
				Requests:        scopedHReqs[hk],
				SharePct:        sharePct,
				Models:          modelSlices,
			})
		}
		sort.Slice(slices, func(i, j int) bool {
			if slices[i].AllocatedMicros != slices[j].AllocatedMicros {
				return slices[i].AllocatedMicros > slices[j].AllocatedMicros
			}
			if slices[i].Tokens != slices[j].Tokens {
				return slices[i].Tokens > slices[j].Tokens
			}
			return slices[i].HarnessID < slices[j].HarnessID
		})

		subActual := sl.exp.TotalActualMicros
		subConfirmed := sl.exp.ConfirmedMicros
		subConfigured := sl.exp.ConfiguredRecurringMicros
		subMetered := sl.exp.MeteredPaygMicros
		subScopedUnallocated := sl.unallocatedMicros

		if consumerFiltered {
			subActual = matchedSubActual
			subConfirmed = matchedSubConfirmed
			subConfigured = matchedSubConfigured
			subMetered = matchedSubPayg
			// UX-02.1 P0: Never include idle fleet spend (unallocated_micros) in filtered consumer totals!
			subScopedUnallocated = 0
		}

		// Skip archived subscriptions that had $0 spend and 0 requests in the selected window
		if sl.dto.ArchivedAtMs != nil && subActual == 0 && sl.unfilteredReqs == 0 {
			continue
		}
		// Under consumer filters, omit completely unrelated idle seats unless explicitly selected by subFilter
		if consumerFiltered && (subFilter == "" || subFilter == "all") && subActual == 0 && sl.filteredReqs == 0 && sl.filteredTokens == 0 {
			continue
		}

		// Populate calendar-accurate daily actual spend using exact UTC millisecond overlap (NO 400-day cap!)
		for _, pa := range sl.periodAllocs {
			sliceAmt := pa.totalActualMicros
			if consumerFiltered {
				sliceAmt = pa.matchedActualMicros
			}
			if sliceAmt == 0 {
				continue
			}
			if pa.isPaygEstimated {
				// Estimated PAYG accrues on the exact UTC days where PAYG traffic occurred
				for _, f := range factsBySub[sl.dto.ID] {
					if f.bucketStartMs < pa.periodStartMs || f.bucketStartMs >= pa.periodEndMs {
						continue
					}
					if harnessFilter != "" && harnessFilter != "all" && f.harnessID != harnessFilter {
						continue
					}
					if projectFilter != "" && projectFilter != "all" && f.projectID != projectFilter {
						continue
					}
					addDayActual(f.dayKey, subCur, "metered", f.apiEquivMicros)
				}
				continue
			}
			ovStart := pa.periodStartMs
			if startMs > ovStart {
				ovStart = startMs
			}
			ovEnd := pa.periodEndMs
			if endMs < ovEnd {
				ovEnd = endMs
			}
			if ovEnd <= ovStart {
				continue
			}
			const dayMs = int64(24 * time.Hour / time.Millisecond)
			firstDay := floorUTCDayMs(ovStart)
			var dayInputs []engine.AllocationInput
			for dStart := firstDay; dStart < ovEnd; dStart += dayMs {
				dEnd := dStart + dayMs
				lo := ovStart
				if dStart > lo {
					lo = dStart
				}
				hi := ovEnd
				if dEnd < hi {
					hi = dEnd
				}
				if hi > lo {
					dk := time.UnixMilli(dStart).UTC().Format("2006-01-02")
					dayInputs = append(dayInputs, engine.AllocationInput{Key: dk, Weight: hi - lo})
				}
			}
			if len(dayInputs) == 0 {
				continue
			}
			for _, da := range engine.AllocateHamilton(sliceAmt, dayInputs) {
				addDayActual(da.Key, subCur, "accrued", da.AllocatedMicros)
			}
		}

		displayActualMicros += subActual
		displayConfirmedMicros += subConfirmed
		displayConfiguredMicros += subConfigured
		displayMeteredMicros += subMetered
		addCurrency(subCur, "actual_spend_micros", subActual)
		addCurrency(subCur, "confirmed_spend_micros", subConfirmed)
		addCurrency(subCur, "configured_recurring_micros", subConfigured)
		addCurrency(subCur, "estimated_payg_micros", subMetered)

		scopedActualByCur[subCur] += subActual
		if consumerFiltered {
			scopedAllocatedByCur[subCur] += matchedSubActual
		} else {
			var subAllocSum int64
			for _, amt := range sl.hpAllocatedMicros {
				subAllocSum += amt
			}
			scopedAllocatedByCur[subCur] += subAllocSum
			scopedUnallocatedByCur[subCur] += sl.unallocatedMicros
		}

		// P1.1 / UX-02.1: Keep selected-scope subscription metrics consistent under consumer filters,
		// while keeping billing currency and API quote currency strictly independent!
		scopeReqs := sl.unfilteredReqs
		scopeFailed := sl.unfilteredFailed
		scopeTokens := sl.unfilteredTokens
		scopeApiEquiv := sl.unfilteredApiEquiv
		scopeUnpriced := sl.unfilteredUnpriced
		apiCurMap := sl.unfilteredApiCur
		if consumerFiltered {
			scopeReqs = sl.filteredReqs
			scopeFailed = sl.filteredFailed
			scopeTokens = sl.filteredTokens
			scopeApiEquiv = sl.filteredApiEquiv
			scopeUnpriced = sl.filteredUnpriced
			apiCurMap = sl.filteredApiCur
		}

		apiEquivCur := subCur
		currencyMismatch := false
		if len(apiCurMap) == 1 {
			for c := range apiCurMap {
				apiEquivCur = c
			}
			currencyMismatch = !strings.EqualFold(apiEquivCur, subCur)
		} else if len(apiCurMap) > 1 {
			apiEquivCur = "MIXED"
			currencyMismatch = true
		}
		if currencyMismatch {
			currencyHasMismatch[subCur] = true
			for c := range apiCurMap {
				currencyHasMismatch[c] = true
			}
		}

		var netSavingsPtr *int64
		var breakEvenPtr *float64
		if !currencyMismatch {
			netSavingsPtr = int64Ptr(scopeApiEquiv - subActual)
			if subActual > 0 {
				breakEvenPtr = float64Ptr(float64(scopeApiEquiv) / float64(subActual))
			}
		}
		// UX-02.1 Section 2: Suppress underutilized recommendations when currencies mismatch,
		// cost is zero, data is incomplete/stale/unpriced, or legacy/fallback estimates dominate!
		trustworthyForRec := !currencyMismatch &&
			sl.exp.TotalActualMicros > 0 &&
			sl.unfilteredUnpriced == 0 &&
			finRepStatus == "complete" &&
			collectionHistoryComplete
		underutil := false
		if trustworthyForRec && sl.dto.BillingMode != "payg_metered" {
			wholeBreakEven := float64(sl.unfilteredApiEquiv) / float64(sl.exp.TotalActualMicros)
			underutil = wholeBreakEven < 0.75
		}
		quotas := quotasBySub[sl.dto.ID]
		if quotas == nil {
			quotas = []QuotaSnapshotDTO{}
		}
		subList = append(subList, &subAgg{
			ID:                            sl.dto.ID,
			Name:                          sl.dto.Name,
			ProviderID:                    sl.dto.ProviderID,
			PlanName:                      sl.dto.PlanName,
			BillingMode:                   sl.dto.BillingMode,
			Currency:                      subCur,
			APIEquivCurrency:              apiEquivCur,
			CurrencyMismatch:              currencyMismatch,
			CostProvenance:                sl.dto.CostProvenance,
			AllocationMethodUsed:          sl.allocMethodUsed,
			AllocationStatus:              sl.allocationStatus,
			ConfirmedSpendMicros:          subConfirmed,
			ConfiguredRecurringMicros:     subConfigured,
			MeteredPaygMicros:             subMetered,
			ProratedFeeMicros:             subActual,
			UnallocatedMicros:             subScopedUnallocated,
			APIEquivMicros:                scopeApiEquiv,
			NetSavingsMicros:              netSavingsPtr,
			BreakEvenRatio:                breakEvenPtr,
			Requests:                      scopeReqs,
			Failed:                        scopeFailed,
			TotalTokens:                   scopeTokens,
			UnpricedRequests:              scopeUnpriced,
			SubscriptionActualSpendMicros: sl.exp.TotalActualMicros,
			SubscriptionUnallocatedMicros: sl.unallocatedMicros,
			SubscriptionAPIEquivMicros:    sl.unfilteredApiEquiv,
			SubscriptionTotalRequests:     sl.unfilteredReqs,
			SubscriptionTotalTokens:       sl.unfilteredTokens,
			Underutilized:                 underutil,
			HarnessAllocations:            slices,
			QuotaSnapshots:                quotas,
		})
	}
	sort.Slice(subList, func(i, j int) bool {
		if subList[i].ProratedFeeMicros != subList[j].ProratedFeeMicros {
			return subList[i].ProratedFeeMicros > subList[j].ProratedFeeMicros
		}
		if subList[i].APIEquivMicros != subList[j].APIEquivMicros {
			return subList[i].APIEquivMicros > subList[j].APIEquivMicros
		}
		return subList[i].ID < subList[j].ID
	})

	// Determine fleet mixed-currency flag early so harness/project/daily aggregations enforce strict currency isolation!
	fleetMixedCurrencies := len(currencyTotals) > 1

	harnessList := make([]*harnessAgg, 0, len(harnessStats))
	bpInputs := make([]engine.AllocationInput, 0, len(harnessStats))
	for _, h := range harnessStats {
		if h.InputTotalTokens > 0 {
			h.CacheHitPct = math.Round(float64(h.CacheReadTokens)*1000.0/float64(h.InputTotalTokens)) / 10.0
		}
		// Build per-currency isolated totals for this harness
		curSet := map[string]struct{}{}
		for c := range h.allocByCur {
			curSet[c] = struct{}{}
		}
		for c := range h.apiEquivByCur {
			curSet[c] = struct{}{}
		}
		h.CurrencyTotals = make(map[string]map[string]int64, len(curSet))
		for c := range curSet {
			al := h.allocByCur[c]
			eq := h.apiEquivByCur[c]
			h.CurrencyTotals[c] = map[string]int64{
				"allocated_micros":   al,
				"api_equiv_micros":   eq,
				"net_savings_micros": eq - al,
			}
		}
		if len(curSet) > 1 {
			h.MixedCurrencies = true
			h.Currency = "MIXED"
			// Never combine incompatible currencies into a single numeric total!
			h.AllocatedMicros = nil
			h.APIEquivMicros = nil
			h.NetSavingsMicros = nil
			h.ShareBasisPoints = nil
		} else {
			h.MixedCurrencies = false
			h.Currency = "USD"
			for c := range curSet {
				h.Currency = c
			}
			h.AllocatedMicros = int64Ptr(h.rawAllocated)
			h.APIEquivMicros = int64Ptr(h.rawAPIEquiv)
			h.NetSavingsMicros = int64Ptr(h.rawAPIEquiv - h.rawAllocated)
		}
		if !fleetMixedCurrencies {
			bpInputs = append(bpInputs, engine.AllocationInput{Key: h.HarnessID, Weight: h.rawAllocated})
		}
		harnessList = append(harnessList, h)
	}
	if !fleetMixedCurrencies {
		for _, bpRow := range engine.AllocateHamilton(filteredAllocatedMicros, bpInputs) {
			if hs, ok := harnessStats[bpRow.Key]; ok {
				hs.ShareBasisPoints = intPtr(bpRow.ShareBasisPoints)
			}
		}
	}
	sort.Slice(harnessList, func(i, j int) bool {
		if !fleetMixedCurrencies && harnessList[i].rawAllocated != harnessList[j].rawAllocated {
			return harnessList[i].rawAllocated > harnessList[j].rawAllocated
		}
		return harnessList[i].TotalTokens > harnessList[j].TotalTokens
	})

	projectList := make([]*projectAgg, 0, len(projectStats))
	for _, p := range projectStats {
		curSet := map[string]struct{}{}
		for c := range p.allocByCur {
			curSet[c] = struct{}{}
		}
		for c := range p.apiEquivByCur {
			curSet[c] = struct{}{}
		}
		p.CurrencyTotals = make(map[string]map[string]int64, len(curSet))
		for c := range curSet {
			al := p.allocByCur[c]
			eq := p.apiEquivByCur[c]
			p.CurrencyTotals[c] = map[string]int64{
				"allocated_micros":   al,
				"api_equiv_micros":   eq,
				"net_savings_micros": eq - al,
			}
		}
		if len(curSet) > 1 {
			p.MixedCurrencies = true
			p.Currency = "MIXED"
			p.AllocatedMicros = nil
			p.APIEquivMicros = nil
		} else {
			p.MixedCurrencies = false
			p.Currency = "USD"
			for c := range curSet {
				p.Currency = c
			}
			p.AllocatedMicros = int64Ptr(p.rawAllocated)
			p.APIEquivMicros = int64Ptr(p.rawAPIEquiv)
		}
		projectList = append(projectList, p)
	}
	sort.Slice(projectList, func(i, j int) bool {
		if !fleetMixedCurrencies && projectList[i].rawAllocated != projectList[j].rawAllocated {
			return projectList[i].rawAllocated > projectList[j].rawAllocated
		}
		return projectList[i].TotalTokens > projectList[j].TotalTokens
	})

	providerList := make([]*providerAgg, 0, len(providerStats))
	for _, pa := range providerStats {
		pa.P50LatencyMs = engine.HistogramPercentile(pa.Hist, 50)
		pa.P95LatencyMs = engine.HistogramPercentile(pa.Hist, 95)
		providerList = append(providerList, pa)
	}
	sort.Slice(providerList, func(i, j int) bool { return providerList[i].TotalTokens > providerList[j].TotalTokens })

	modelList := make([]*modelAgg, 0, len(modelStats))
	for _, m := range modelStats {
		m.P50LatencyMs = engine.HistogramPercentile(m.Hist, 50)
		m.P95LatencyMs = engine.HistogramPercentile(m.Hist, 95)
		if m.InputTotal > 0 {
			m.CacheHitPct = math.Round(float64(m.CacheRead)*1000.0/float64(m.InputTotal)) / 10.0
		}
		modelList = append(modelList, m)
	}
	sort.Slice(modelList, func(i, j int) bool { return modelList[i].TotalTokens > modelList[j].TotalTokens })

	dayList := make([]*dayAgg, 0, len(days))
	for _, d := range days {
		byCur := dayActualByCur[d.Date]
		if len(byCur) > 0 {
			d.ActualSpendByCurrency = byCur
		}
		if acc := dayAccruedByCur[d.Date]; len(acc) > 0 {
			d.AccruedSpendByCurrency = acc
		}
		if met := dayMeteredByCur[d.Date]; len(met) > 0 {
			d.MeteredSpendByCurrency = met
		}
		if post := dayPostedByCur[d.Date]; len(post) > 0 {
			d.PostedInvoiceByCurrency = post
		}
		if !fleetMixedCurrencies {
			var sum int64
			for _, v := range byCur {
				sum += v
			}
			d.ActualSpendMicros = int64Ptr(sum)
		} else {
			d.ActualSpendMicros = nil
		}
		dayList = append(dayList, d)
	}
	sort.Slice(dayList, func(i, j int) bool { return dayList[i].Date < dayList[j].Date })

	pricingCov := 100.0
	attrCov := 100.0
	if totalReqs > 0 {
		pricingCov = math.Round(float64(pricedReqs)*1000.0/float64(totalReqs)) / 10.0
		attrCov = math.Round(float64(attrReqs)*1000.0/float64(totalReqs)) / 10.0
	}
	pricedTokens := pricingProv.PricedTokens
	unpricedTokens := pricingProv.UnpricedTokens
	if pricingProv.RawTotalReqs < totalReqs && totalTokens > (pricedTokens+unpricedTokens) {
		// Account for post-retention rolled-up tokens where raw usage_events were pruned
		remTokens := totalTokens - (pricedTokens + unpricedTokens)
		if unpricedReqs == 0 {
			pricedTokens += remTokens
		} else if pricedReqs == 0 {
			unpricedTokens += remTokens
		} else {
			pricedTokens += (remTokens * pricedReqs) / totalReqs
			unpricedTokens = totalTokens - pricedTokens
		}
	}
	pricingTokenCov := 100.0
	if totalTokens > 0 {
		pricingTokenCov = math.Round(float64(pricedTokens)*1000.0/float64(totalTokens)) / 10.0
	}

	fleetResidual := fleetActualMicros - (fleetAllocatedMicros + fleetUnallocatedMicros)

	// Compute per-currency net savings, currency summaries, AND fleet vs scoped reconciliation (UX-02.1 P0)
	// Opposite residuals in different currencies can NEVER cancel out!
	type currencyReconSlice struct {
		ActualSpendMicros int64 `json:"actual_spend_micros"`
		AllocatedMicros   int64 `json:"allocated_micros"`
		UnallocatedMicros int64 `json:"unallocated_micros"`
		ResidualMicros    int64 `json:"residual_micros"`
		Reconciled        bool  `json:"reconciled"`
	}
	type currencyReconEntry struct {
		Currency string             `json:"currency"`
		Fleet    currencyReconSlice `json:"fleet"`
		Scoped   currencyReconSlice `json:"scoped"`
	}
	reconByCurrency := map[string]currencyReconEntry{}
	currencySummaries := map[string]map[string]any{}

	allCurrenciesReconciled := true
	for cur, ct := range currencyTotals {
		fAct := ct["fleet_actual_spend_micros"]
		fAlloc := ct["allocated_micros"]
		fUnalloc := ct["unallocated_micros"]
		fRes := fAct - (fAlloc + fUnalloc)

		sAct := scopedActualByCur[cur]
		sAlloc := scopedAllocatedByCur[cur]
		sUnalloc := scopedUnallocatedByCur[cur]
		sRes := sAct - (sAlloc + sUnalloc)

		ct["residual_micros"] = fRes
		ct["scoped_residual_micros"] = sRes

		comparable := !currencyHasMismatch[cur]
		var curNetSavings any
		if comparable {
			ns := ct["api_equiv_micros"] - ct["actual_spend_micros"]
			ct["net_savings_micros"] = ns
			curNetSavings = ns
		} else {
			ct["net_savings_micros"] = 0
			curNetSavings = nil
		}

		if fRes != 0 || sRes != 0 {
			allCurrenciesReconciled = false
		}
		reconByCurrency[cur] = currencyReconEntry{
			Currency: cur,
			Fleet: currencyReconSlice{
				ActualSpendMicros: fAct,
				AllocatedMicros:   fAlloc,
				UnallocatedMicros: fUnalloc,
				ResidualMicros:    fRes,
				Reconciled:        fRes == 0,
			},
			Scoped: currencyReconSlice{
				ActualSpendMicros: sAct,
				AllocatedMicros:   sAlloc,
				UnallocatedMicros: sUnalloc,
				ResidualMicros:    sRes,
				Reconciled:        sRes == 0,
			},
		}
		currencySummaries[cur] = map[string]any{
			"currency":                    cur,
			"actual_spend_micros":         ct["actual_spend_micros"],
			"confirmed_spend_micros":      ct["confirmed_spend_micros"],
			"configured_recurring_micros": ct["configured_recurring_micros"],
			"estimated_payg_micros":       ct["estimated_payg_micros"],
			"api_equiv_micros":            ct["api_equiv_micros"],
			"net_savings_micros":          curNetSavings,
			"comparable":                  comparable,
		}
	}

	windowAllocStatus := "finalised"
	for _, sItem := range subList {
		if sItem.AllocationStatus != "finalised" {
			windowAllocStatus = "provisional"
			break
		}
	}
	if len(subList) == 0 && s.nowMs() < endMs {
		windowAllocStatus = "provisional"
	}

	mixedCurrencies := len(currencyTotals) > 1
	overviewCurrency := "USD"
	if len(currencyTotals) == 1 {
		for k := range currencyTotals {
			overviewCurrency = k
		}
	} else if mixedCurrencies {
		overviewCurrency = "MIXED"
	}
	effAllocLabel := allocOverride
	if effAllocLabel == "" {
		effAllocLabel = "subscription_default"
	}

	// P0.3 / UX-02.1: When multiple currencies exist without an FX policy, NEVER return consolidated numeric
	// monetary totals (return nil -> JSON null instead of adding USD + EUR or AOA + USD!).
	var (
		outConfirmed, outConfigured, outEstPayg, outActual, outApiEquiv, outNetSavings any
		recActual, recAlloc, recUnalloc, recFiltAlloc, recResidual                     any
		recScopedActual, recScopedAlloc, recScopedUnalloc, recScopedResidual           any
	)
	if !mixedCurrencies {
		outConfirmed = displayConfirmedMicros
		outConfigured = displayConfiguredMicros
		outEstPayg = displayMeteredMicros
		outActual = displayActualMicros
		outApiEquiv = totalAPIEquiv
		outNetSavings = totalAPIEquiv - displayActualMicros
		recActual = fleetActualMicros
		recAlloc = fleetAllocatedMicros
		recUnalloc = fleetUnallocatedMicros
		recFiltAlloc = filteredAllocatedMicros
		recResidual = fleetResidual
		if single, ok := reconByCurrency[overviewCurrency]; ok {
			recScopedActual = single.Scoped.ActualSpendMicros
			recScopedAlloc = single.Scoped.AllocatedMicros
			recScopedUnalloc = single.Scoped.UnallocatedMicros
			recScopedResidual = single.Scoped.ResidualMicros
		} else {
			recScopedActual = int64(0)
			recScopedAlloc = int64(0)
			recScopedUnalloc = int64(0)
			recScopedResidual = int64(0)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"window": map[string]any{
			"start_ms":          startMs,
			"end_ms":            endMs,
			"allocation_method": effAllocLabel,
			"allocation_status": windowAllocStatus,
			"consumer_filtered": consumerFiltered,
			"truncated":         false,
		},
		"overview": map[string]any{
			"currency":                     overviewCurrency,
			"total_requests":               totalReqs,
			"successful_requests":          totalReqs - failedReqs,
			"failed_requests":              failedReqs,
			"rate_limited_requests":        rateLimitReqs,
			"priced_requests":              pricedReqs,
			"unpriced_requests":            unpricedReqs,
			"partial_unsupported_requests": pricingProv.PartialUnsupportedReqs,
			"fallback_estimate_requests":   pricingProv.FallbackEstimateReqs,
			"stale_quote_requests":         pricingProv.StaleQuoteReqs,
			"legacy_baseline_requests":     pricingProv.LegacyBaselineReqs,
			"override_requests":            pricingProv.OverrideReqs,
			"total_tokens":                 totalTokens,
			"priced_tokens":                pricedTokens,
			"unpriced_tokens":              unpricedTokens,
			"input_uncached_tokens":        inUncached,
			"cache_read_tokens":            cacheRead,
			"cache_write_tokens":           cacheWrite,
			"output_non_reason_tokens":     outNonReason,
			"reasoning_tokens":             reasoning,
			"confirmed_spend_micros":       outConfirmed,
			"configured_recurring_micros":  outConfigured,
			"estimated_payg_micros":        outEstPayg,
			"metered_payg_micros":          outEstPayg,
			"actual_spend_micros":          outActual,
			"api_equiv_micros":             outApiEquiv,
			"net_savings_micros":           outNetSavings,
			"p50_latency_ms":               engine.HistogramPercentile(overallHist, 50),
			"p95_latency_ms":               engine.HistogramPercentile(overallHist, 95),
			"pricing_coverage_pct":         pricingCov,
			"pricing_token_coverage_pct":   pricingTokenCov,
			"attribution_coverage_pct":     attrCov,
			"collection_completeness_pct":  compPct,
			"collection_history_status":    collectionHistoryStatus,
			"collection_history_complete":  collectionHistoryComplete,
			"historical_dropped_events":    historicalDropped,
			"latest_collector_status":      latestCollectorStatus,
			"financial_reporting_status":   finRepStatus,
			"mixed_currencies":             mixedCurrencies,
		},
		"rollup_backfill":    backfill,
		"currency_totals":    currencyTotals,
		"currency_summaries": currencySummaries,
		"reconciliation": map[string]any{
			"actual_spend_micros":        recActual,
			"allocated_micros":           recAlloc,
			"unallocated_micros":         recUnalloc,
			"filtered_allocated_micros":  recFiltAlloc,
			"residual_micros":            recResidual,
			"scoped_actual_spend_micros": recScopedActual,
			"scoped_allocated_micros":    recScopedAlloc,
			"scoped_unallocated_micros":  recScopedUnalloc,
			"scoped_residual_micros":     recScopedResidual,
			"by_currency":                reconByCurrency,
			"reconciled":                 fleetResidual == 0 && allCurrenciesReconciled,
		},
		"daily_series":  dayList,
		"providers":     providerList,
		"subscriptions": subList,
		"harnesses":     harnessList,
		"projects":      projectList,
		"models":        modelList,
	})
}

func (s *Server) handleListRequests(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := s.nowMs()
	startMs := parseInt64Query(r, "start_ms", now-30*24*3600*1000)
	endMs := parseInt64Query(r, "end_ms", now+60*1000)
	limit := int(parseInt64Query(r, "limit", 50))
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	offset := int(parseInt64Query(r, "offset", 0))
	if offset < 0 {
		offset = 0
	}
	cursorStr := strings.TrimSpace(r.URL.Query().Get("cursor"))
	snapshotMaxID := parseInt64Query(r, "snapshot_max_id", 0)
	if snapshotMaxID <= 0 {
		_ = s.store.SQL.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM usage_events`).Scan(&snapshotMaxID)
	}

	qStr := strings.TrimSpace(r.URL.Query().Get("q"))
	statusFilter := r.URL.Query().Get("status")
	provFilter := strings.TrimSpace(r.URL.Query().Get("provider_id"))
	subFilter := strings.TrimSpace(r.URL.Query().Get("subscription_id"))
	harnessFilter := strings.TrimSpace(r.URL.Query().Get("harness_id"))
	projectFilter := strings.TrimSpace(r.URL.Query().Get("project_id"))

	where := []string{"requested_at >= ?", "requested_at <= ?"}
	args := []any{startMs, endMs}
	if snapshotMaxID > 0 {
		where = append(where, "id <= ?")
		args = append(args, snapshotMaxID)
	}
	if provFilter != "" && provFilter != "all" {
		where = append(where, "provider_id = ?")
		args = append(args, provFilter)
	}
	if subFilter != "" && subFilter != "all" {
		where = append(where, "subscription_id = ?")
		args = append(args, subFilter)
	}
	if harnessFilter != "" && harnessFilter != "all" {
		where = append(where, "COALESCE(harness_id,'unattributed') = ?")
		args = append(args, harnessFilter)
	}
	if projectFilter != "" && projectFilter != "all" {
		where = append(where, "COALESCE(project_id,'unattributed') = ?")
		args = append(args, projectFilter)
	}
	if qStr != "" {
		like := "%" + qStr + "%"
		where = append(where, "(request_id LIKE ? OR executed_model LIKE ? OR provider_id LIKE ? OR COALESCE(harness_id,'') LIKE ?)")
		args = append(args, like, like, like, like)
	}
	switch statusFilter {
	case "failed":
		where = append(where, "failed = 1")
	case "rate_limited":
		where = append(where, "http_status = 429")
	case "unpriced":
		where = append(where, "pricing_status IN ('unpriced_model', 'partial_unsupported')")
	case "ok":
		where = append(where, "failed = 0")
	}

	countWhereSQL := strings.Join(where, " AND ")
	var total int64
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM usage_events WHERE `+countWhereSQL), args...).Scan(&total)

	pageWhere := append([]string{}, where...)
	pageArgs := append([]any{}, args...)
	useCursor := false
	if cursorStr != "" {
		parts := strings.SplitN(cursorStr, ":", 2)
		if len(parts) == 2 {
			cTs, err1 := strconv.ParseInt(parts[0], 10, 64)
			cID, err2 := strconv.ParseInt(parts[1], 10, 64)
			if err1 == nil && err2 == nil {
				pageWhere = append(pageWhere, "(requested_at < ? OR (requested_at = ? AND id < ?))")
				pageArgs = append(pageArgs, cTs, cTs, cID)
				useCursor = true
			}
		}
	}

	query := `
		SELECT id, request_id, COALESCE(trace_id,''), requested_at, collection_source, provider_id,
		       COALESCE(upstream_account_id,''), COALESCE(subscription_id,''), COALESCE(requested_alias,''), executed_model, is_substituted,
		       reasoning_effort, service_tier, stream,
		       COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''), attribution_status,
		       latency_ms, ttft_ms, failed, http_status, COALESCE(failure_category,''),
		       token_quality, input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
		       output_non_reason_tokens, reasoning_tokens, total_tokens,
		       COALESCE(pricing_schedule_id,''), pricing_schedule_version, COALESCE(pricing_source,''), COALESCE(pricing_match_reason,''),
		       pricing_validated_at, pricing_restated_at, COALESCE(pricing_restatement_reason,''),
		       pricing_status, COALESCE(api_equiv_currency,'USD'), api_equiv_micros, safe_headers_json
		FROM usage_events
		WHERE ` + strings.Join(pageWhere, " AND ") + `
		ORDER BY requested_at DESC, id DESC
		LIMIT ?`
	pageArgs = append(pageArgs, limit+1)
	if !useCursor && offset > 0 {
		query += ` OFFSET ?`
		pageArgs = append(pageArgs, offset)
	}

	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(query), pageArgs...)
	if err != nil {
		internalError(w, "list requests", err)
		return
	}
	defer rows.Close()

	type rowMeta struct {
		id    int64
		reqAt int64
		ev    map[string]any
	}
	collected := make([]rowMeta, 0, limit+1)
	for rows.Next() {
		var (
			id, reqAt, latMs, inU, cR, cW, outNR, reas, totTok                                                    int64
			reqID, traceID, src, prov, acctID, subID, alias, model, effort, tier, hID, projID, agID, attrSt       string
			failCat, tokQ, prSchedID, prSource, prMatchReason, prRestateReason, prSt, apiCur, hdrsJSON             string
			isSub, streamInt, failedInt, httpSt                                                                   int
			ttft, prSchedVer, prValAt, prRestateAt, apiM                                                          sql.NullInt64
		)
		if scanErr := rows.Scan(
			&id, &reqID, &traceID, &reqAt, &src, &prov,
			&acctID, &subID, &alias, &model, &isSub,
			&effort, &tier, &streamInt,
			&hID, &projID, &agID, &attrSt,
			&latMs, &ttft, &failedInt, &httpSt, &failCat,
			&tokQ, &inU, &cR, &cW,
			&outNR, &reas, &totTok,
			&prSchedID, &prSchedVer, &prSource, &prMatchReason,
			&prValAt, &prRestateAt, &prRestateReason,
			&prSt, &apiCur, &apiM, &hdrsJSON,
		); scanErr != nil {
			continue
		}
		var ttftPtr, apiPtr, verPtr, valAtPtr, restateAtPtr *int64
		if ttft.Valid {
			v := ttft.Int64
			ttftPtr = &v
		}
		if apiM.Valid {
			v := apiM.Int64
			apiPtr = &v
		}
		if prSchedVer.Valid {
			v := prSchedVer.Int64
			verPtr = &v
		}
		if prValAt.Valid {
			v := prValAt.Int64
			valAtPtr = &v
		}
		if prRestateAt.Valid {
			v := prRestateAt.Int64
			restateAtPtr = &v
		}
		var safeHdrs map[string]string
		_ = json.Unmarshal([]byte(hdrsJSON), &safeHdrs)
		collected = append(collected, rowMeta{
			id:    id,
			reqAt: reqAt,
			ev: map[string]any{
				"id":                         id,
				"request_id":                 reqID,
				"trace_id":                   traceID,
				"requested_at_ms":            reqAt,
				"collection_source":          src,
				"provider_id":                prov,
				"upstream_account_id":        acctID,
				"subscription_id":            subID,
				"requested_alias":            alias,
				"executed_model":             model,
				"is_substituted":             isSub != 0,
				"reasoning_effort":           effort,
				"service_tier":               tier,
				"stream":                     streamInt != 0,
				"harness_id":                 hID,
				"project_id":                 projID,
				"agent_id":                   agID,
				"attribution_status":         attrSt,
				"latency_ms":                 latMs,
				"ttft_ms":                    ttftPtr,
				"failed":                     failedInt != 0,
				"http_status":                httpSt,
				"failure_category":           failCat,
				"token_quality":              tokQ,
				"input_uncached_tokens":      inU,
				"cache_read_tokens":          cR,
				"cache_write_tokens":         cW,
				"output_non_reason_tokens":   outNR,
				"reasoning_tokens":           reas,
				"total_tokens":               totTok,
				"pricing_schedule_id":        prSchedID,
				"pricing_schedule_version":   verPtr,
				"pricing_source":             prSource,
				"pricing_match_reason":       prMatchReason,
				"pricing_validated_at_ms":    valAtPtr,
				"pricing_restated_at_ms":     restateAtPtr,
				"pricing_restatement_reason": prRestateReason,
				"pricing_status":             prSt,
				"api_equiv_currency":         apiCur,
				"api_equiv_micros":           apiPtr,
				"safe_headers":               safeHdrs,
			},
		})
	}

	hasMore := len(collected) > limit
	if hasMore {
		collected = collected[:limit]
	}
	events := make([]map[string]any, 0, len(collected))
	var nextCursor string
	for _, rm := range collected {
		events = append(events, rm.ev)
	}
	if hasMore && len(collected) > 0 {
		last := collected[len(collected)-1]
		nextCursor = fmt.Sprintf("%d:%d", last.reqAt, last.id)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"total":           total,
		"snapshot_max_id": snapshotMaxID,
		"next_cursor":     nextCursor,
		"has_more":        hasMore,
		"events":          events,
	})
}

// --- Upstream Accounts & Account-to-Subscription Links (H1.2) ---

func (s *Server) handleListUpstreamAccounts(w http.ResponseWriter, r *http.Request) {
	rows, err := s.store.SQL.QueryContext(r.Context(), `
		SELECT a.id, a.proxy_instance_id, a.provider_id, COALESCE(a.auth_id,''), COALESCE(a.auth_index,''),
		       a.account_label, a.auth_type, a.status, a.first_seen_at, a.retired_at,
		       COALESCE((
		           SELECT l.subscription_id FROM account_subscription_links l
		           WHERE l.upstream_account_id = a.id AND l.effective_to IS NULL
		           ORDER BY l.effective_from DESC LIMIT 1
		       ), '')
		FROM upstream_accounts a
		ORDER BY a.provider_id ASC, a.account_label ASC
	`)
	if err != nil {
		internalError(w, "list upstream accounts", err)
		return
	}
	defer rows.Close()
	out := []UpstreamAccountDTO{}
	for rows.Next() {
		var dto UpstreamAccountDTO
		var ret sql.NullInt64
		if err := rows.Scan(&dto.ID, &dto.ProxyInstanceID, &dto.ProviderID, &dto.AuthID, &dto.AuthIndex, &dto.AccountLabel, &dto.AuthType, &dto.Status, &dto.FirstSeenAtMs, &ret, &dto.ActiveSubscriptionID); err == nil {
			if ret.Valid {
				v := ret.Int64
				dto.RetiredAtMs = &v
			}
			out = append(out, dto)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": out})
}

func (s *Server) handleUpsertUpstreamAccount(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var dto UpstreamAccountDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if id != "" {
		dto.ID = id
	}
	if dto.ID == "" || dto.ProviderID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "id and provider_id are required"})
		return
	}
	if dto.ProxyInstanceID == "" {
		dto.ProxyInstanceID = "proxy-primary"
	}
	if dto.AccountLabel == "" {
		dto.AccountLabel = dto.ProviderID + " (" + dto.ID + ")"
	}
	if dto.AuthType == "" {
		dto.AuthType = "oauth"
	}
	if dto.Status == "" {
		dto.Status = "active"
	}
	now := time.Now().UnixMilli()
	if dto.FirstSeenAtMs == 0 {
		dto.FirstSeenAtMs = now
	}
	ctx := r.Context()
	s.ensureProxyInstance(ctx, s.store.SQL, dto.ProxyInstanceID, "native_plugin", now)
	s.ensureProvider(ctx, s.store.SQL, dto.ProviderID, now)
	acctHash := engine.HMACKeyHash(s.cfg.HMACSalt, dto.ProxyInstanceID+"|"+dto.ProviderID+"|"+dto.AuthID+"|"+dto.AuthIndex+"|"+dto.ID)

	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO upstream_accounts(id, proxy_instance_id, provider_id, auth_id, auth_index, account_key_hash, account_label, auth_type, status, first_seen_at, retired_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			account_label=excluded.account_label,
			auth_id=CASE WHEN excluded.auth_id != '' THEN excluded.auth_id ELSE upstream_accounts.auth_id END,
			auth_index=CASE WHEN excluded.auth_index != '' THEN excluded.auth_index ELSE upstream_accounts.auth_index END,
			auth_type=excluded.auth_type,
			status=excluded.status,
			retired_at=excluded.retired_at
	`), dto.ID, dto.ProxyInstanceID, dto.ProviderID, dto.AuthID, dto.AuthIndex, acctHash, dto.AccountLabel, dto.AuthType, dto.Status, dto.FirstSeenAtMs, dto.RetiredAtMs)
	if err != nil {
		internalError(w, "upsert upstream account", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

type linkAccountRequest struct {
	SubscriptionID   string `json:"subscription_id"`
	EffectiveMode    string `json:"effective_mode"` // now | first_activity | subscription_activation | custom
	EffectiveFromMs  int64  `json:"effective_from_ms"`
	BackfillUnlinked bool   `json:"backfill_unlinked"`
}

func (s *Server) resolveAccountLinkEffectiveFrom(
	ctx context.Context,
	acctID string,
	req linkAccountRequest,
) (effFrom int64, acctProv string, subProv string, extendLinkID string, overlapErr string, httpErr int, errMsg string) {
	var acctFirstSeen int64
	if err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT provider_id, first_seen_at FROM upstream_accounts WHERE id = ?
	`), acctID).Scan(&acctProv, &acctFirstSeen); err != nil {
		return 0, "", "", "", "", http.StatusNotFound, "upstream account not found"
	}

	var subActivated int64
	if err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT provider_id, activated_at FROM subscriptions WHERE id = ?
	`), req.SubscriptionID).Scan(&subProv, &subActivated); err != nil {
		return 0, acctProv, "", "", "", http.StatusNotFound, "target subscription not found"
	}

	if !strings.EqualFold(acctProv, subProv) {
		return 0, acctProv, subProv, "", "", http.StatusBadRequest, fmt.Sprintf("provider mismatch: account belongs to %q but subscription belongs to %q", acctProv, subProv)
	}

	now := time.Now().UnixMilli()
	mode := strings.ToLower(strings.TrimSpace(req.EffectiveMode))
	switch mode {
	case "first_activity":
		var minEvt, minQuota sql.NullInt64
		_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
			SELECT MIN(requested_at) FROM usage_events WHERE upstream_account_id = ?
		`), acctID).Scan(&minEvt)
		_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
			SELECT MIN(observed_at) FROM quota_snapshots WHERE upstream_account_id = ?
		`), acctID).Scan(&minQuota)
		var earliest int64
		if minEvt.Valid && minEvt.Int64 > 0 {
			earliest = minEvt.Int64
		}
		if minQuota.Valid && minQuota.Int64 > 0 && (earliest == 0 || minQuota.Int64 < earliest) {
			earliest = minQuota.Int64
		}
		if acctFirstSeen > 0 && (earliest == 0 || acctFirstSeen < earliest) {
			earliest = acctFirstSeen
		}
		if earliest > 0 {
			effFrom = earliest
		} else {
			effFrom = now
		}
	case "subscription_activation":
		if subActivated > 0 {
			effFrom = subActivated
		} else {
			effFrom = now
		}
	case "now":
		effFrom = now
	default:
		if req.EffectiveFromMs > 0 {
			effFrom = req.EffectiveFromMs
		} else if req.BackfillUnlinked {
			var minEvt, minQuota sql.NullInt64
			_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
				SELECT MIN(requested_at) FROM usage_events WHERE upstream_account_id = ? AND subscription_id IS NULL
			`), acctID).Scan(&minEvt)
			_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
				SELECT MIN(observed_at) FROM quota_snapshots WHERE upstream_account_id = ? AND subscription_id IS NULL
			`), acctID).Scan(&minQuota)
			var earliest int64
			if minEvt.Valid && minEvt.Int64 > 0 {
				earliest = minEvt.Int64
			}
			if minQuota.Valid && minQuota.Int64 > 0 && (earliest == 0 || minQuota.Int64 < earliest) {
				earliest = minQuota.Int64
			}
			if earliest > 0 {
				effFrom = earliest
			} else {
				effFrom = now
			}
		} else {
			effFrom = now
		}
	}

	// Prevent overlapping historical assignments: always reject if effFrom overlaps any closed link.
	var closedOverlapCount int64
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT COUNT(*) FROM account_subscription_links
		WHERE upstream_account_id = ?
		  AND effective_to IS NOT NULL AND effective_to > ?
	`), acctID, effFrom).Scan(&closedOverlapCount)
	if closedOverlapCount > 0 {
		overlapErr = "effective_from_ms overlaps an existing historical or active subscription assignment for this account"
		return effFrom, acctProv, subProv, "", overlapErr, 0, ""
	}

	// Check open links with effective_from >= effFrom.
	// Allow explicit retrospective extension (backfill_unlinked = true) ONLY when the sole open link
	// belongs to the exact same target subscription and no closed historical link overlaps [effFrom, effective_from).
	rows, qErr := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT id, subscription_id FROM account_subscription_links
		WHERE upstream_account_id = ?
		  AND effective_to IS NULL AND effective_from >= ?
		ORDER BY effective_from ASC
	`), acctID, effFrom)
	if qErr == nil {
		defer rows.Close()
		type openHit struct {
			id    string
			subID string
		}
		var hits []openHit
		for rows.Next() {
			var h openHit
			if sErr := rows.Scan(&h.id, &h.subID); sErr == nil {
				hits = append(hits, h)
			}
		}
		if len(hits) == 1 && req.BackfillUnlinked && hits[0].subID == req.SubscriptionID {
			extendLinkID = hits[0].id
		} else if len(hits) > 0 {
			overlapErr = "effective_from_ms overlaps an existing historical or active subscription assignment for this account"
		}
	}
	return effFrom, acctProv, subProv, extendLinkID, overlapErr, 0, ""
}

func (s *Server) handlePreviewLinkAccountSubscription(w http.ResponseWriter, r *http.Request) {
	acctID := r.PathValue("id")
	var req linkAccountRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if acctID == "" || req.SubscriptionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "upstream_account_id and subscription_id are required"})
		return
	}
	ctx := r.Context()
	effFrom, _, _, _, overlapErr, httpErr, errMsg := s.resolveAccountLinkEffectiveFrom(ctx, acctID, req)
	if httpErr != 0 {
		writeJSON(w, httpErr, map[string]any{"error": errMsg})
		return
	}

	var reqCount, tokSum, apiSum int64
	var minTs, maxTs sql.NullInt64
	if req.BackfillUnlinked {
		_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
			SELECT COUNT(*), COALESCE(SUM(total_tokens), 0), COALESCE(SUM(COALESCE(api_equiv_micros, 0)), 0),
			       MIN(requested_at), MAX(requested_at)
			FROM usage_events
			WHERE upstream_account_id = ? AND subscription_id IS NULL AND requested_at >= ?
		`), acctID, effFrom).Scan(&reqCount, &tokSum, &apiSum, &minTs, &maxTs)
	}
	var earliestPtr, latestPtr *int64
	if minTs.Valid {
		v := minTs.Int64
		earliestPtr = &v
	}
	if maxTs.Valid {
		v := maxTs.Int64
		latestPtr = &v
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"upstream_account_id":       acctID,
		"subscription_id":           req.SubscriptionID,
		"effective_from_ms":         effFrom,
		"affected_requests":         reqCount,
		"affected_tokens":           tokSum,
		"affected_api_equiv_micros": apiSum,
		"earliest_event_ms":         earliestPtr,
		"latest_event_ms":           latestPtr,
		"overlap_conflict":          overlapErr,
	})
}

func (s *Server) handleLinkAccountSubscription(w http.ResponseWriter, r *http.Request) {
	acctID := r.PathValue("id")
	var req linkAccountRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if acctID == "" || req.SubscriptionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "upstream_account_id and subscription_id are required"})
		return
	}

	ctx := r.Context()
	effFrom, _, _, extendLinkID, overlapErr, httpErr, errMsg := s.resolveAccountLinkEffectiveFrom(ctx, acctID, req)
	if httpErr != 0 {
		writeJSON(w, httpErr, map[string]any{"error": errMsg})
		return
	}
	if overlapErr != "" {
		writeJSON(w, http.StatusConflict, map[string]any{"error": overlapErr})
		return
	}
	now := time.Now().UnixMilli()

	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		internalError(w, "begin link tx", err)
		return
	}
	defer func() { _ = tx.Rollback() }()

	var linkID string
	if extendLinkID != "" {
		// Explicit retrospective extension of the same active subscription link (A02)
		linkID = extendLinkID
		if _, err = tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE account_subscription_links
			SET effective_from = ?
			WHERE id = ?
		`), effFrom, linkID); err != nil {
			internalError(w, "extend existing link effective_from", err)
			return
		}
	} else {
		// Close any currently open assignment at effFrom (preserving prior historical attribution!)
		_, err = tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE account_subscription_links
			SET effective_to = ?
			WHERE upstream_account_id = ? AND effective_to IS NULL AND effective_from < ?
		`), effFrom, acctID, effFrom)
		if err != nil {
			internalError(w, "close prior link", err)
			return
		}

		randBuf := make([]byte, 6)
		_, _ = rand.Read(randBuf)
		linkID = "lnk-" + hex.EncodeToString(randBuf)
		_, err = tx.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO account_subscription_links(id, upstream_account_id, subscription_id, effective_from, effective_to, created_at)
			VALUES(?, ?, ?, ?, NULL, ?)
		`), linkID, acctID, req.SubscriptionID, effFrom, now)
		if err != nil {
			internalError(w, "create link", err)
			return
		}
	}

	var backfilled, backfilledQuotas int64
	if req.BackfillUnlinked {
		res, bErr := tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE usage_events
			SET subscription_id = ?
			WHERE upstream_account_id = ? AND subscription_id IS NULL AND requested_at >= ?
		`), req.SubscriptionID, acctID, effFrom)
		if bErr != nil {
			internalError(w, "backfill unlinked events", bErr)
			return
		}
		backfilled, _ = res.RowsAffected()

		// P1.5 + A02: Reconcile eligible earlier unattributed quota snapshots from effFrom onward without duplication
		qRes, qErr := tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE quota_snapshots
			SET subscription_id = ?
			WHERE upstream_account_id = ? AND subscription_id IS NULL AND observed_at >= ?
		`), req.SubscriptionID, acctID, effFrom)
		if qErr != nil {
			internalError(w, "backfill unlinked quota snapshots", qErr)
			return
		}
		backfilledQuotas, _ = qRes.RowsAffected()
	}

	if err := tx.Commit(); err != nil {
		internalError(w, "commit link tx", err)
		return
	}
	if backfilled > 0 {
		// P0.2 / P1: Retention-safe rebuild AND propagate rebuild failures!
		if rErr := s.rebuildRollupsFromBucket(ctx, (effFrom/hourMs)*hourMs); rErr != nil {
			internalError(w, "rebuild rollups after account backfill", rErr)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"link_id":             linkID,
		"upstream_account_id": acctID,
		"subscription_id":     req.SubscriptionID,
		"effective_from_ms":   effFrom,
		"backfilled_events":   backfilled,
		"backfilled_quotas":   backfilledQuotas,
	})
}

// --- Billing Periods & Confirmed Charges (H1.4 / P0.3 Transactional Ledger) ---

func (s *Server) hasOverlappingBillingPeriod(ctx context.Context, exec interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}, subID, excludeID string, startMs, endMs int64) bool {
	var cnt int64
	_ = exec.QueryRowContext(ctx, s.store.Rebind(`
		SELECT COUNT(*) FROM billing_periods
		WHERE subscription_id = ? AND id != ?
		  AND period_start < ? AND period_end > ?
	`), subID, excludeID, endMs, startMs).Scan(&cnt)
	return cnt > 0
}

func (s *Server) handleListBillingPeriods(w http.ResponseWriter, r *http.Request) {
	subID := r.PathValue("id")
	bySub := s.loadBillingPeriodsBySubscription(r.Context())
	recs := bySub[subID]
	out := make([]BillingPeriodDTO, 0, len(recs))
	for _, p := range recs {
		out = append(out, BillingPeriodDTO{
			ID:                   p.ID,
			SubscriptionID:       p.SubscriptionID,
			PeriodStartMs:        p.PeriodStart,
			PeriodEndMs:          p.PeriodEnd,
			Status:               p.Status,
			Currency:             p.Currency,
			BaseFeeMicros:        p.BaseFeeMicros,
			OverageMicros:        p.OverageMicros,
			ConfirmedTotalMicros: p.ConfirmedTotalMicros,
			ConfirmedChargesSum:  p.ConfirmedChargesSum,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"billing_periods": out})
}

// handleCreateBillingPeriod creates a billing period if it does not already exist (idempotent).
// Unlike PUT, it NEVER overwrites an existing period's base_fee_micros or confirmed_total_micros!
func (s *Server) handleCreateBillingPeriod(w http.ResponseWriter, r *http.Request) {
	subID := r.PathValue("id")
	var dto BillingPeriodDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	dto.SubscriptionID = subID
	if dto.SubscriptionID == "" || dto.PeriodEndMs <= dto.PeriodStartMs {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "subscription_id and valid period_start_ms < period_end_ms are required"})
		return
	}
	ctx := r.Context()

	// Idempotent lookup: return existing period untouched if exact (subscription_id, period_start, period_end) already exists!
	var existing BillingPeriodDTO
	var conf sql.NullInt64
	err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT id, subscription_id, period_start, period_end, status, currency, base_fee_micros, overage_micros, confirmed_total_micros
		FROM billing_periods
		WHERE subscription_id = ? AND period_start = ? AND period_end = ?
		LIMIT 1
	`), dto.SubscriptionID, dto.PeriodStartMs, dto.PeriodEndMs).Scan(
		&existing.ID, &existing.SubscriptionID, &existing.PeriodStartMs, &existing.PeriodEndMs,
		&existing.Status, &existing.Currency, &existing.BaseFeeMicros, &existing.OverageMicros, &conf,
	)
	if err == nil {
		if conf.Valid {
			v := conf.Int64
			existing.ConfirmedTotalMicros = &v
		}
		writeJSON(w, http.StatusOK, existing)
		return
	}

	if dto.ID == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		dto.ID = "bp-" + hex.EncodeToString(b)
	}
	if s.hasOverlappingBillingPeriod(ctx, s.store.SQL, dto.SubscriptionID, dto.ID, dto.PeriodStartMs, dto.PeriodEndMs) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "billing period overlaps an existing billing period for this subscription"})
		return
	}
	if dto.Status == "" {
		dto.Status = "open"
	}
	if dto.Currency == "" {
		dto.Currency = "USD"
	}
	_, insErr := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO billing_periods(id, subscription_id, period_start, period_end, status, currency, base_fee_micros, overage_micros, confirmed_total_micros)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
	`), dto.ID, dto.SubscriptionID, dto.PeriodStartMs, dto.PeriodEndMs, dto.Status, dto.Currency, dto.BaseFeeMicros, dto.OverageMicros, dto.ConfirmedTotalMicros)
	if insErr != nil {
		internalError(w, "create billing period", insErr)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleUpsertBillingPeriod(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var dto BillingPeriodDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if id != "" {
		dto.ID = id
	}
	if dto.ID == "" || dto.SubscriptionID == "" || dto.PeriodEndMs <= dto.PeriodStartMs {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "id, subscription_id, and valid period_start_ms < period_end_ms are required"})
		return
	}
	ctx := r.Context()
	if s.hasOverlappingBillingPeriod(ctx, s.store.SQL, dto.SubscriptionID, dto.ID, dto.PeriodStartMs, dto.PeriodEndMs) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "billing period overlaps an existing billing period for this subscription"})
		return
	}
	if dto.Status == "" {
		dto.Status = "open"
	}
	if dto.Currency == "" {
		dto.Currency = "USD"
	}
	// Preserve existing confirmed_total_micros if caller omitted it on an update (P0.3 safety!)
	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO billing_periods(id, subscription_id, period_start, period_end, status, currency, base_fee_micros, overage_micros, confirmed_total_micros)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			period_start=excluded.period_start, period_end=excluded.period_end, status=excluded.status,
			currency=excluded.currency, base_fee_micros=excluded.base_fee_micros,
			overage_micros=excluded.overage_micros,
			confirmed_total_micros=COALESCE(excluded.confirmed_total_micros, billing_periods.confirmed_total_micros)
	`), dto.ID, dto.SubscriptionID, dto.PeriodStartMs, dto.PeriodEndMs, dto.Status, dto.Currency, dto.BaseFeeMicros, dto.OverageMicros, dto.ConfirmedTotalMicros)
	if err != nil {
		internalError(w, "upsert billing period", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleListBillingPeriodCharges(w http.ResponseWriter, r *http.Request) {
	bpID := r.PathValue("id")
	rows, err := s.store.SQL.QueryContext(r.Context(), s.store.Rebind(`
		SELECT id, billing_period_id, charge_type, provenance, currency, amount_micros, charged_at, notes
		FROM subscription_charges WHERE billing_period_id = ? ORDER BY charged_at ASC, id ASC
	`), bpID)
	if err != nil {
		internalError(w, "list charges", err)
		return
	}
	defer rows.Close()
	out := []SubscriptionChargeDTO{}
	for rows.Next() {
		var c SubscriptionChargeDTO
		if err := rows.Scan(&c.ID, &c.BillingPeriodID, &c.ChargeType, &c.Provenance, &c.Currency, &c.AmountMicros, &c.ChargedAtMs, &c.Notes); err == nil {
			out = append(out, c)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"charges": out})
}

// handleConfirmBillingPeriod explicitly reconciles a billing period's confirmed invoice total
// inside a transaction (P0.1). Any difference between the confirmed invoice total and existing
// itemized confirmed charges is persisted as a distinct 'reconciliation_adjustment' ledger entry,
// so subsequent overages or credits NEVER destroy the confirmed balance ($10 -> confirm $200 -> +$15 = $215).
func (s *Server) handleConfirmBillingPeriod(w http.ResponseWriter, r *http.Request) {
	bpID := r.PathValue("id")
	var body struct {
		ConfirmedTotalMicros int64  `json:"confirmed_total_micros"`
		Status               string `json:"status"`
		Notes                string `json:"notes"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	st := body.Status
	if st == "" {
		st = "reconciled"
	}

	ctx := r.Context()
	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		internalError(w, "begin confirm tx", err)
		return
	}
	defer func() { _ = tx.Rollback() }()

	var bpCurrency string
	var bpStart int64
	if err := tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT currency, period_start FROM billing_periods WHERE id = ?
	`), bpID).Scan(&bpCurrency, &bpStart); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "billing period not found"})
		return
	}

	var curSum int64
	_ = tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT COALESCE(SUM(amount_micros), 0) FROM subscription_charges
		WHERE billing_period_id = ? AND provenance = 'confirmed'
	`), bpID).Scan(&curSum)

	diff := body.ConfirmedTotalMicros - curSum
	var adjID string
	if diff != 0 {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		adjID = "chg-recon-" + hex.EncodeToString(b)
		note := strings.TrimSpace(body.Notes)
		if note == "" {
			note = "Invoice confirmation reconciliation adjustment"
		}
		if _, iErr := tx.ExecContext(ctx, s.store.Rebind(`
			INSERT INTO subscription_charges(id, billing_period_id, charge_type, provenance, currency, amount_micros, charged_at, notes)
			VALUES(?, ?, 'reconciliation_adjustment', 'confirmed', ?, ?, ?, ?)
		`), adjID, bpID, bpCurrency, diff, time.Now().UnixMilli(), note); iErr != nil {
			internalError(w, "record invoice reconciliation adjustment", iErr)
			return
		}
	}

	if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
		UPDATE billing_periods SET confirmed_total_micros = ?, status = ? WHERE id = ?
	`), body.ConfirmedTotalMicros, st, bpID); uErr != nil {
		internalError(w, "confirm billing period", uErr)
		return
	}

	if err := tx.Commit(); err != nil {
		internalError(w, "commit confirm tx", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"id":                        bpID,
		"confirmed_total_micros":    body.ConfirmedTotalMicros,
		"reconciliation_diff_micros": diff,
		"reconciliation_charge_id":  adjID,
		"status":                    st,
	})
}

// handleAddSubscriptionCharge appends a charge transactionally & idempotently (P0.1 / P0.3).
//   - Rejects charges whose currency does not match the billing period currency (HTTP 400).
//   - Preserves any prior un-itemized reconciliation difference before appending the new charge
//     so $10 itemized -> confirm $200 -> append $15 overage ALWAYS yields $215.00!
func (s *Server) handleAddSubscriptionCharge(w http.ResponseWriter, r *http.Request) {
	bpID := r.PathValue("id")
	var dto SubscriptionChargeDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	dto.BillingPeriodID = bpID
	if dto.ID == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		dto.ID = "chg-" + hex.EncodeToString(b)
	}
	if dto.ChargeType == "" {
		dto.ChargeType = "base_fee"
	}
	if dto.Provenance == "" {
		dto.Provenance = "confirmed"
	}
	if dto.ChargedAtMs == 0 {
		dto.ChargedAtMs = time.Now().UnixMilli()
	}

	ctx := r.Context()
	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		internalError(w, "begin charge tx", err)
		return
	}
	defer func() { _ = tx.Rollback() }()

	var bpCurrency string
	var bpStart int64
	var existingConf sql.NullInt64
	if err := tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT currency, period_start, confirmed_total_micros FROM billing_periods WHERE id = ?
	`), bpID).Scan(&bpCurrency, &bpStart, &existingConf); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "billing period not found"})
		return
	}
	if dto.Currency == "" {
		dto.Currency = bpCurrency
	} else if !strings.EqualFold(dto.Currency, bpCurrency) {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": fmt.Sprintf("charge currency %q does not match billing period currency %q", dto.Currency, bpCurrency),
		})
		return
	}

	// Idempotency check on charge ID
	var existingChargeID string
	if err := tx.QueryRowContext(ctx, s.store.Rebind(`SELECT id FROM subscription_charges WHERE id = ?`), dto.ID).Scan(&existingChargeID); err == nil {
		writeJSON(w, http.StatusOK, dto)
		return
	}

	// P0.1 protection: if confirmed_total_micros differs from existing itemized confirmed charges
	// (e.g. legacy period confirmed without reconciliation entry), materialize the exact diff first!
	if existingConf.Valid && dto.Provenance == "confirmed" {
		var priorSum int64
		_ = tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT COALESCE(SUM(amount_micros), 0) FROM subscription_charges WHERE billing_period_id = ? AND provenance = 'confirmed'
		`), bpID).Scan(&priorSum)
		if diff := existingConf.Int64 - priorSum; diff != 0 {
			b := make([]byte, 6)
			_, _ = rand.Read(b)
			reconID := "chg-recon-" + hex.EncodeToString(b)
			_, mErr := tx.ExecContext(ctx, s.store.Rebind(`
				INSERT INTO subscription_charges(id, billing_period_id, charge_type, provenance, currency, amount_micros, charged_at, notes)
				VALUES(?, ?, 'reconciliation_adjustment', 'confirmed', ?, ?, ?, 'Preserved prior confirmed invoice reconciliation difference')
			`), reconID, bpID, bpCurrency, diff, bpStart)
			if mErr != nil {
				internalError(w, "preserve confirmed reconciliation diff", mErr)
				return
			}
		}
	}

	_, err = tx.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO subscription_charges(id, billing_period_id, charge_type, provenance, currency, amount_micros, charged_at, notes)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?)
	`), dto.ID, dto.BillingPeriodID, dto.ChargeType, dto.Provenance, dto.Currency, dto.AmountMicros, dto.ChargedAtMs, dto.Notes)
	if err != nil {
		internalError(w, "add subscription charge", err)
		return
	}

	if existingConf.Valid && dto.Provenance == "confirmed" {
		var newSum int64
		_ = tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT COALESCE(SUM(amount_micros), 0) FROM subscription_charges WHERE billing_period_id = ? AND provenance = 'confirmed'
		`), bpID).Scan(&newSum)
		if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
			UPDATE billing_periods SET confirmed_total_micros = ? WHERE id = ?
		`), newSum, bpID); uErr != nil {
			internalError(w, "sync confirmed total", uErr)
			return
		}
	}

	if err := tx.Commit(); err != nil {
		internalError(w, "commit charge tx", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

// --- Quotas (H1.7 / Remaining Quotas by Seat, Window & Model) ---

func (s *Server) handleListQuotas(w http.ResponseWriter, r *http.Request) {
	bySub := s.loadLatestQuotasBySubscription(r.Context())
	out := []QuotaSnapshotDTO{}
	keys := make([]string, 0, len(bySub))
	for k := range bySub {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		out = append(out, bySub[k]...)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].ObservedAtMs != out[j].ObservedAtMs {
			return out[i].ObservedAtMs > out[j].ObservedAtMs
		}
		return out[i].ID > out[j].ID
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"quotas":         out,
		"quota_backfill": s.GetQuotaBackfillStatus(r.Context()),
	})
}

type quotaValidationError struct {
	msg string
}

func (e *quotaValidationError) Error() string { return e.msg }

func (s *Server) insertManualQuotaSnapshot(ctx context.Context, tx *sql.Tx, dto QuotaSnapshotDTO) (string, error) {
	if strings.TrimSpace(dto.WindowKind) == "" {
		return "", &quotaValidationError{"window_kind is required"}
	}
	if dto.UtilizationPct != nil {
		u := *dto.UtilizationPct
		if math.IsNaN(u) || math.IsInf(u, 0) || u < 0 || u > 100 {
			return "", &quotaValidationError{"utilization_pct must be a finite number in [0, 100]"}
		}
	}
	if dto.ObservedAtMs == 0 {
		dto.ObservedAtMs = s.nowMs()
	}
	if dto.ModelScope == "" {
		dto.ModelScope = "*"
	}
	if dto.Provenance == "" {
		dto.Provenance = "provider_reported"
	}
	if dto.UnitLabel == "" {
		dto.UnitLabel = "percent"
	}

	instID := strings.TrimSpace(dto.ProxyInstanceID)
	if instID == "" {
		instID = s.cfg.ProxyInstanceID
	}
	if instID == "" {
		instID = "proxy-primary"
	}
	prov := strings.ToLower(strings.TrimSpace(dto.ProviderID))

	// Resolve or canonically register the upstream account (reusing resolveOrCreateUpstreamAccount
	// so instance-aware account_key_hash is ALWAYS populated — fixes P0 NOT NULL failure on idle seats).
	acctID := strings.TrimSpace(dto.UpstreamAccountID)
	var existingInst, existingProv string
	foundExisting := false
	if acctID != "" {
		err := tx.QueryRowContext(ctx, s.store.Rebind(`
			SELECT COALESCE(proxy_instance_id,''), COALESCE(provider_id,'')
			FROM upstream_accounts WHERE id = ?
		`), acctID).Scan(&existingInst, &existingProv)
		if err == nil {
			foundExisting = true
			if dto.ProxyInstanceID != "" && existingInst != "" && existingInst != instID {
				return "", &quotaValidationError{fmt.Sprintf("upstream_account_id %q belongs to proxy_instance_id %q, not %q", acctID, existingInst, instID)}
			}
			if prov != "" && existingProv != "" && strings.ToLower(existingProv) != prov {
				return "", &quotaValidationError{fmt.Sprintf("upstream_account_id %q belongs to provider %q, not %q", acctID, existingProv, prov)}
			}
			if prov == "" {
				prov = strings.ToLower(existingProv)
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return "", fmt.Errorf("lookup upstream account: %w", err)
		}
	}

	if !foundExisting {
		if prov == "" {
			return "", &quotaValidationError{"upstream_account_id does not exist and provider_id is required to register an idle account"}
		}
		// Q03: Block ambiguous idle-account writes when multiple proxy instances exist and caller omitted proxy_instance_id!
		if strings.TrimSpace(dto.ProxyInstanceID) == "" {
			var distinctInst int
			if qErr := tx.QueryRowContext(ctx, `
				SELECT COUNT(*) FROM (
					SELECT id AS inst_id FROM proxy_instances
					UNION
					SELECT proxy_instance_id AS inst_id FROM upstream_accounts WHERE proxy_instance_id != ''
				) t
			`).Scan(&distinctInst); qErr != nil {
				return "", fmt.Errorf("check registered proxy instances: %w", qErr)
			}
			if distinctInst > 1 {
				return "", &quotaValidationError{"proxy_instance_id is required when multiple proxy instances are registered"}
			}
		}
		authID := strings.TrimSpace(dto.AuthID)
		authIndex := strings.TrimSpace(dto.AuthIndex)
		accountID := strings.TrimSpace(dto.AccountID)
		if authID == "" && authIndex == "" && accountID == "" {
			if acctID != "" {
				authID = acctID
			} else {
				return "", &quotaValidationError{"idle account registration requires auth_id, auth_index, or account_id"}
			}
		}
		s.ensureProxyInstance(ctx, tx, instID, "management_refresh", dto.ObservedAtMs)
		s.ensureProvider(ctx, tx, prov, dto.ObservedAtMs)
		canonicalID, regErr := s.resolveOrCreateUpstreamAccount(
			ctx, tx, instID, prov, authID, authIndex, accountID, "oauth", dto.ObservedAtMs,
		)
		if regErr != nil {
			return "", fmt.Errorf("register idle upstream account: %w", regErr)
		}
		if canonicalID == "" {
			return "", &quotaValidationError{"unable to derive canonical upstream account identity"}
		}
		acctID = canonicalID
		if lbl := strings.TrimSpace(dto.AccountLabel); lbl != "" {
			_, _ = tx.ExecContext(ctx, s.store.Rebind(`
				UPDATE upstream_accounts SET account_label = ? WHERE id = ?
			`), lbl, acctID)
		}
	}

	// Server-side subscription reconciliation at observation time (P1.1):
	// Always prefer the effective account_subscription_links row at observed_at.
	effectiveSubID := s.resolveSubscriptionForAccountAt(ctx, tx, acctID, dto.ObservedAtMs)
	suppliedSubID := strings.TrimSpace(dto.SubscriptionID)
	resolvedSubID := effectiveSubID

	if effectiveSubID != "" {
		if suppliedSubID != "" && suppliedSubID != effectiveSubID {
			return "", &quotaValidationError{fmt.Sprintf("subscription_id %q conflicts with effective link %q for account %q at observation time", suppliedSubID, effectiveSubID, acctID)}
		}
	} else if suppliedSubID != "" {
		// Only allow caller-supplied subscription_id if the account has NO link history at all
		// AND the subscription exists for the exact same provider.
		var linkCount int
		_ = tx.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM account_subscription_links WHERE upstream_account_id = ?`), acctID).Scan(&linkCount)
		if linkCount == 0 {
			var subProv string
			if qErr := tx.QueryRowContext(ctx, s.store.Rebind(`SELECT provider_id FROM subscriptions WHERE id = ?`), suppliedSubID).Scan(&subProv); qErr != nil {
				return "", &quotaValidationError{fmt.Sprintf("subscription_id %q not found", suppliedSubID)}
			}
			if prov != "" && strings.ToLower(subProv) != prov {
				return "", &quotaValidationError{fmt.Sprintf("subscription_id %q provider %q does not match account provider %q", suppliedSubID, subProv, prov)}
			}
			resolvedSubID = suppliedSubID
		}
	}

	var subNull sql.NullString
	if resolvedSubID != "" {
		subNull = sql.NullString{String: resolvedSubID, Valid: true}
	}
	var statusNull, planNull sql.NullString
	if strings.TrimSpace(dto.WindowStatus) != "" {
		statusNull = sql.NullString{String: strings.ToLower(strings.TrimSpace(dto.WindowStatus)), Valid: true}
	}
	if strings.TrimSpace(dto.PlanType) != "" {
		planNull = sql.NullString{String: strings.TrimSpace(dto.PlanType), Valid: true}
	}
	rl := 0
	if dto.RateLimited {
		rl = 1
	}
	_, err := tx.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO quota_snapshots(
			upstream_account_id, subscription_id, observed_at, window_kind, model_scope,
			provenance, utilization_pct, remaining_units, limit_units, unit_label,
			resets_at, rate_limited, window_status, plan_type, window_seconds
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`), acctID, subNull, dto.ObservedAtMs, dto.WindowKind, dto.ModelScope,
		dto.Provenance, dto.UtilizationPct, dto.RemainingUnits, dto.LimitUnits, dto.UnitLabel,
		dto.ResetsAtMs, rl, statusNull, planNull, dto.WindowSeconds)
	return acctID, err
}

func (s *Server) handleRecordQuotaSnapshot(w http.ResponseWriter, r *http.Request) {
	var dto QuotaSnapshotDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	tx, err := s.store.SQL.BeginTx(r.Context(), nil)
	if err != nil {
		internalError(w, "begin quota tx", err)
		return
	}
	defer func() { _ = tx.Rollback() }()
	acctID, err := s.insertManualQuotaSnapshot(r.Context(), tx, dto)
	if err != nil {
		var valErr *quotaValidationError
		if errors.As(err, &valErr) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": valErr.Error()})
			return
		}
		internalError(w, "record quota snapshot", err)
		return
	}
	if err := tx.Commit(); err != nil {
		internalError(w, "commit quota tx", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "upstream_account_id": acctID})
}

func (s *Server) handleRecordQuotaSnapshotBatch(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Snapshots []QuotaSnapshotDTO `json:"snapshots"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if len(req.Snapshots) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "recorded": 0, "failed": 0, "errors": []any{}})
		return
	}
	// Per-snapshot isolated transactions so one malformed/invalid account NEVER aborts the other seats!
	type batchErr struct {
		Index             int    `json:"index"`
		UpstreamAccountID string `json:"upstream_account_id"`
		WindowKind        string `json:"window_kind"`
		Error             string `json:"error"`
	}
	recorded := 0
	errs := []batchErr{}
	resolvedIDs := make([]string, len(req.Snapshots))

	for i, dto := range req.Snapshots {
		tx, err := s.store.SQL.BeginTx(r.Context(), nil)
		if err != nil {
			errs = append(errs, batchErr{Index: i, UpstreamAccountID: dto.UpstreamAccountID, WindowKind: dto.WindowKind, Error: err.Error()})
			continue
		}
		acctID, insErr := s.insertManualQuotaSnapshot(r.Context(), tx, dto)
		if insErr != nil {
			_ = tx.Rollback()
			errs = append(errs, batchErr{Index: i, UpstreamAccountID: dto.UpstreamAccountID, WindowKind: dto.WindowKind, Error: insErr.Error()})
			continue
		}
		if cErr := tx.Commit(); cErr != nil {
			errs = append(errs, batchErr{Index: i, UpstreamAccountID: dto.UpstreamAccountID, WindowKind: dto.WindowKind, Error: cErr.Error()})
			continue
		}
		resolvedIDs[i] = acctID
		recorded++
	}

	status := http.StatusOK
	if recorded == 0 && len(errs) > 0 {
		status = http.StatusBadRequest
	}
	writeJSON(w, status, map[string]any{
		"ok":                   len(errs) == 0,
		"recorded":             recorded,
		"failed":               len(errs),
		"errors":               errs,
		"resolved_account_ids": resolvedIDs,
	})
}

// --- Subscriptions, Pricing, Identities, Alerts, Backup, SSE ---

func (s *Server) handleListSubscriptions(w http.ResponseWriter, r *http.Request) {
	includeArchived := r.URL.Query().Get("include_archived") == "true"
	writeJSON(w, http.StatusOK, map[string]any{"subscriptions": s.loadSubscriptions(r.Context(), includeArchived)})
}

func (s *Server) handleUpsertSubscription(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var dto SubscriptionDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if id != "" {
		dto.ID = id
	}
	if dto.ID == "" || dto.Name == "" || dto.ProviderID == "" || dto.MonthlyFeeMicros < 0 || dto.OverageMicros < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "id, name, provider_id, and non-negative fees are required"})
		return
	}
	if dto.Currency == "" {
		dto.Currency = "USD"
	}
	if dto.BillingMode == "" {
		dto.BillingMode = "fixed_recurring"
	}
	if dto.BillingFrequency == "" {
		dto.BillingFrequency = "monthly"
	}
	if dto.BillingAnchorDay < 1 || dto.BillingAnchorDay > 31 {
		dto.BillingAnchorDay = 1
	}
	if dto.AllocationMethod == "" {
		dto.AllocationMethod = "api_equivalent"
	}
	if dto.CostProvenance == "" {
		dto.CostProvenance = "configured_recurring"
	}
	nowTime := time.Now().UTC()
	now := nowTime.UnixMilli()
	ctx := r.Context()

	// P0.5 fix: Preserve existing activated_at on edit; default NEW subscriptions to today UTC (NEVER Jan 2025!)
	activatedAt := dto.ActivatedAtMs
	if activatedAt == 0 {
		var existingActivated int64
		if err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT activated_at FROM subscriptions WHERE id = ?`), dto.ID).Scan(&existingActivated); err == nil && existingActivated > 0 {
			activatedAt = existingActivated
		} else {
			activatedAt = time.Date(nowTime.Year(), nowTime.Month(), nowTime.Day(), 0, 0, 0, 0, time.UTC).UnixMilli()
		}
	}
	dto.ActivatedAtMs = activatedAt
	s.ensureProvider(ctx, s.store.SQL, dto.ProviderID, now)
	labelsJSON, _ := json.Marshal(dto.Labels)

	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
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
	`), dto.ID, dto.Name, dto.ProviderID, dto.PlanName, dto.BillingMode, dto.Currency, dto.MonthlyFeeMicros, dto.OverageMicros, dto.BillingFrequency, dto.BillingAnchorDay, activatedAt, dto.CancelledAtMs, dto.ArchivedAtMs, dto.AllocationMethod, string(labelsJSON), dto.CostProvenance, now)
	if err != nil {
		internalError(w, "upsert subscription", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

// handleDeleteSubscription soft-archives the subscription instead of physically deleting it,
// preserving all historical billing_periods, subscription_charges, and attribution records (P1).
func (s *Server) handleDeleteSubscription(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	now := time.Now().UnixMilli()
	res, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`
		UPDATE subscriptions
		SET archived_at = ?, cancelled_at = COALESCE(cancelled_at, ?), updated_at = ?
		WHERE id = ?
	`), now, now, now, id)
	if err != nil {
		internalError(w, "archive subscription", err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "subscription not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"archived": id, "archived_at_ms": now})
}

func (s *Server) handleListPricing(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	nowMs := s.nowMs()
	staleAfter := s.staleAfterMs()
	filter := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("filter")))
	includeSuperseded := r.URL.Query().Get("include_superseded") == "true"

	schedules := s.loadPricingSchedules(ctx)
	out := make([]PricingScheduleResponseDTO, 0, len(schedules))
	for _, sc := range schedules {
		freshness := computeScheduleFreshness(sc, nowMs, staleAfter)
		if !includeSuperseded && freshness == "superseded" && filter != "superseded" {
			continue
		}
		switch filter {
		case "overrides":
			if sc.PricingSource != "custom_override" {
				continue
			}
		case "fallback":
			if sc.PricingSource != "openrouter_estimate" && sc.PricingSource != "openrouter_catalog" {
				continue
			}
		case "stale":
			if freshness != "stale" && freshness != "legacy_baseline" {
				continue
			}
		case "unsupported":
			if sc.Status != "unsupported" && len(sc.UnsupportedDimensions) == 0 {
				continue
			}
		case "legacy":
			if !sc.IsLegacyBaseline && sc.PricingSource != "legacy_seed" {
				continue
			}
		}
		unsup := sc.UnsupportedDimensions
		if unsup == nil {
			unsup = []string{}
		}
		out = append(out, PricingScheduleResponseDTO{
			ID:                      sc.ID,
			ProviderID:              sc.ProviderID,
			ModelID:                 sc.ModelID,
			SourceProviderID:        sc.SourceProviderID,
			SourceModelID:           sc.SourceModelID,
			MatchReason:             sc.MatchReason,
			Unit:                    sc.Unit,
			ServiceTier:             sc.ServiceTier,
			ContextTierMinTokens:    sc.ContextTierMinTokens,
			Currency:                sc.Currency,
			InputMicrosPer1M:        sc.InputMicrosPer1M,
			OutputMicrosPer1M:       sc.OutputMicrosPer1M,
			CacheReadMicrosPer1M:    sc.CacheReadMicrosPer1M,
			CacheWrite5mMicrosPer1M: sc.CacheWrite5mMicrosPer1M,
			CacheWrite1hMicrosPer1M: sc.CacheWrite1hMicrosPer1M,
			ReasoningMicrosPer1M:    sc.ReasoningMicrosPer1M,
			EffectiveFromMs:         sc.EffectiveFrom,
			EffectiveToMs:           sc.EffectiveTo,
			PricingSource:           sc.PricingSource,
			Version:                 sc.Version,
			ObservedAtMs:            sc.ObservedAt,
			ValidatedAtMs:           sc.ValidatedAt,
			IsLegacyBaseline:        sc.IsLegacyBaseline,
			CacheReadSupported:      sc.CacheReadSupported,
			CacheWrite5mSupported:   sc.CacheWrite5mSupported,
			CacheWrite1hSupported:   sc.CacheWrite1hSupported,
			ReasoningRateMode:       sc.ReasoningRateMode,
			UnsupportedDimensions:   unsup,
			Status:                  sc.Status,
			FreshnessStatus:         freshness,
			Notes:                   sc.Notes,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schedules":       out,
		"unpriced_models": s.loadUnpricedObservedModels(ctx),
		"sync_status":     s.pricingSyncer.GetStatus(ctx),
	})
}

// handleUpsertPricing creates a NEW IMMUTABLE pricing schedule version (F01).
// Prior versions are NEVER overwritten in place:
//   - Active versions with effective_from < newEffectiveFrom have their half-open validity closed (effective_to = newEffectiveFrom).
//   - Active versions with effective_from >= newEffectiveFrom are marked superseded (effective_to = effective_from) while keeping their original tariff intact for historical audit.
//   - Every version receives a distinct persistent ID so delayed events in earlier periods still resolve the original tariff!
func (s *Server) handleUpsertPricing(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var dto PricingScheduleDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if id != "" {
		dto.ID = id
	}
	if valErrs := validatePricingScheduleFields(0, &dto, false); len(valErrs) > 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":  valErrs[0].Error,
			"errors": valErrs,
		})
		return
	}
	now := s.nowMs()
	if dto.EffectiveFromMs == 0 {
		dto.EffectiveFromMs = now
	}
	matchReason := strings.TrimSpace(dto.MatchReason)
	if matchReason == "" {
		matchReason = "manual_override"
		if dto.PricingSource != "custom_override" {
			matchReason = "exact_canonical"
		}
	}
	srcProv := strings.TrimSpace(dto.SourceProviderID)
	if srcProv == "" {
		srcProv = dto.ProviderID
	}
	srcModel := strings.TrimSpace(dto.SourceModelID)
	if srcModel == "" {
		srcModel = dto.ModelID
	}
	unit := strings.TrimSpace(dto.Unit)
	if unit == "" {
		unit = "usd_per_1m_tokens"
	}
	crSup, cw5Sup, cw1Sup, reasMode, unsupJSON := resolvePricingSemantics(dto)

	ctx := r.Context()
	tx, txErr := s.store.SQL.BeginTx(ctx, nil)
	if txErr != nil {
		internalError(w, "begin pricing tx", txErr)
		return
	}
	defer func() { _ = tx.Rollback() }()

	s.ensureProvider(ctx, tx, dto.ProviderID, now)

	// Find max existing version and any open/active schedules for the same logical key
	var maxVer int
	_ = tx.QueryRowContext(ctx, s.store.Rebind(`
		SELECT COALESCE(MAX(version), 0) FROM pricing_schedules
		WHERE provider_id = ? AND model_id = ? AND service_tier = ? AND context_tier_min_tokens = ? AND pricing_source = ?
	`), dto.ProviderID, dto.ModelID, dto.ServiceTier, dto.ContextTierMinTokens, dto.PricingSource).Scan(&maxVer)
	nextVer := maxVer + 1

	// Close validity intervals of active prior versions without modifying their rates or IDs!
	priorRows, pErr := tx.QueryContext(ctx, s.store.Rebind(`
		SELECT id, effective_from, effective_to FROM pricing_schedules
		WHERE provider_id = ? AND model_id = ? AND service_tier = ? AND context_tier_min_tokens = ?
		  AND pricing_source = ? AND status = 'active'
	`), dto.ProviderID, dto.ModelID, dto.ServiceTier, dto.ContextTierMinTokens, dto.PricingSource)
	if pErr != nil {
		internalError(w, "query prior pricing versions", pErr)
		return
	}
	type priorRec struct {
		id      string
		effFrom int64
		effTo   sql.NullInt64
	}
	var priors []priorRec
	for priorRows.Next() {
		var pr priorRec
		if priorRows.Scan(&pr.id, &pr.effFrom, &pr.effTo) == nil {
			priors = append(priors, pr)
		}
	}
	_ = priorRows.Close()

	for _, pr := range priors {
		// Only adjust prior schedules whose validity interval overlaps [dto.EffectiveFromMs, +inf)
		if pr.effTo.Valid && pr.effTo.Int64 <= dto.EffectiveFromMs {
			continue
		}
		if pr.effFrom < dto.EffectiveFromMs {
			// Preserve historical validity [pr.effFrom, dto.EffectiveFromMs) cleanly!
			if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
				UPDATE pricing_schedules SET effective_to = ?, status = 'superseded' WHERE id = ?
			`), dto.EffectiveFromMs, pr.id); uErr != nil {
				internalError(w, "close prior pricing version", uErr)
				return
			}
		} else {
			// Prior schedule starts at or after new version -> supersede with zero-width [t, t) while keeping immutable row!
			if _, uErr := tx.ExecContext(ctx, s.store.Rebind(`
				UPDATE pricing_schedules SET effective_to = effective_from, status = 'superseded' WHERE id = ?
			`), pr.id); uErr != nil {
				internalError(w, "supersede overlapping pricing version", uErr)
				return
			}
		}
	}

	// Ensure distinct persistent ID (never overwrite an existing immutable row!)
	var idCollision int
	_ = tx.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM pricing_schedules WHERE id = ?`), dto.ID).Scan(&idCollision)
	if idCollision > 0 {
		rb := make([]byte, 4)
		_, _ = rand.Read(rb)
		dto.ID = fmt.Sprintf("%s-v%d-%s", dto.ID, nextVer, hex.EncodeToString(rb))
	}
	dto.Version = nextVer

	obsAt := now
	if dto.ObservedAtMs != nil {
		obsAt = *dto.ObservedAtMs
	}
	valAt := now
	if dto.ValidatedAtMs != nil {
		valAt = *dto.ValidatedAtMs
	}
	isLeg := 0
	if dto.IsLegacyBaseline {
		isLeg = 1
	}

	_, err := tx.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO pricing_schedules(
			id, provider_id, model_id, source_provider_id, source_model_id, match_reason, unit,
			service_tier, context_tier_min_tokens, currency,
			input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
			cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
			effective_from, effective_to, pricing_source, version, observed_at, validated_at,
			is_legacy_baseline, cache_read_supported, cache_write_5m_supported, cache_write_1h_supported, reasoning_rate_mode,
			unsupported_dimensions_json, status, notes
		)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
	`), dto.ID, dto.ProviderID, dto.ModelID, srcProv, srcModel, matchReason, unit,
		dto.ServiceTier, dto.ContextTierMinTokens, dto.Currency,
		dto.InputMicrosPer1M, dto.OutputMicrosPer1M, dto.CacheReadMicrosPer1M,
		dto.CacheWrite5mMicrosPer1M, dto.CacheWrite1hMicrosPer1M, dto.ReasoningMicrosPer1M,
		dto.EffectiveFromMs, dto.EffectiveToMs, dto.PricingSource, nextVer, obsAt, valAt,
		isLeg, crSup, cw5Sup, cw1Sup, reasMode, unsupJSON, dto.Notes)
	if err != nil {
		internalError(w, "insert immutable pricing version", err)
		return
	}
	if cErr := tx.Commit(); cErr != nil {
		internalError(w, "commit pricing version", cErr)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

// handleDeletePricing retires a schedule whenever historical usage_events reference it (F01),
// preserving full auditability of past priced events.
func (s *Server) handleDeletePricing(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	var refCount int64
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM usage_events WHERE pricing_schedule_id = ?`), id).Scan(&refCount)
	if refCount > 0 {
		now := s.nowMs()
		res, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
			UPDATE pricing_schedules SET status = 'retired', effective_to = COALESCE(effective_to, ?) WHERE id = ?
		`), now, id)
		if err != nil {
			internalError(w, "retire pricing schedule", err)
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "pricing schedule not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"retired": id, "referenced_events": refCount})
		return
	}
	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`DELETE FROM pricing_schedules WHERE id = ?`), id)
	if err != nil {
		internalError(w, "delete pricing", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

func (s *Server) handleReprice(w http.ResponseWriter, r *http.Request) {
	req, decErr := decodeRequiredRepriceRequest(w, r)
	if decErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": decErr.Error()})
		return
	}
	job, err := s.executeResumableReprice(r.Context(), req)
	if err != nil {
		if errors.Is(err, ErrRepriceRequestEmpty) || errors.Is(err, ErrPreviewRequired) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if errors.Is(err, ErrRepriceJobNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		if errors.Is(err, ErrPreviewStale) {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		internalError(w, "reprice events", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"repriced": job.UpdatedEvents, "job": job})
}

func (s *Server) repriceEvents(ctx context.Context, providerFilter, modelFilter string) (int64, error) {
	schedules := s.loadPricingSchedules(ctx)
	const chunkSize = 1000
	var lastID int64
	var totalUpdated int64

	type item struct {
		id              int64
		prov, mod, tier string
		reqAt           int64
		failed          bool
		b               engine.CanonicalTokenBreakdown
	}

	for {
		where := []string{"id > ?"}
		args := []any{lastID}
		if providerFilter != "" {
			where = append(where, "provider_id = ?")
			args = append(args, providerFilter)
		}
		if modelFilter != "" {
			where = append(where, "executed_model = ?")
			args = append(args, modelFilter)
		}
		rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
			SELECT id, provider_id, executed_model, service_tier, requested_at, failed, token_quality,
			       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			       output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens
			FROM usage_events WHERE `+strings.Join(where, " AND ")+` ORDER BY id ASC LIMIT `+strconv.Itoa(chunkSize)), args...)
		if err != nil {
			return totalUpdated, err
		}
		var todo []item
		for rows.Next() {
			var it item
			var failedInt int
			var tokQ string
			if err := rows.Scan(&it.id, &it.prov, &it.mod, &it.tier, &it.reqAt, &failedInt, &tokQ,
				&it.b.InputUncachedTokens, &it.b.CacheReadTokens, &it.b.CacheWrite5mTokens, &it.b.CacheWrite1hTokens,
				&it.b.OutputNonReasonTokens, &it.b.ReasoningTokens, &it.b.UnclassifiedTokens, &it.b.TotalTokens); err == nil {
				it.failed = failedInt != 0
				it.b.Quality = engine.TokenQuality(tokQ)
				todo = append(todo, it)
				lastID = it.id
			}
		}
		_ = rows.Close()
		if len(todo) == 0 {
			break
		}

		tx, txErr := s.store.SQL.BeginTx(ctx, nil)
		if txErr != nil {
			return totalUpdated, txErr
		}
		updQ := s.store.Rebind(`UPDATE usage_events SET pricing_schedule_id = ?, pricing_status = ?, api_equiv_currency = ?, api_equiv_micros = ? WHERE id = ?`)
		for _, it := range todo {
			sched := matchSchedule(schedules, it.prov, it.mod, it.tier, it.b.InputUncachedTokens+it.b.CacheReadTokens, it.reqAt)
			priced := engine.PriceEvent(it.b, sched, it.failed)
			var schedID sql.NullString
			if priced.ScheduleID != nil {
				schedID = sql.NullString{String: *priced.ScheduleID, Valid: true}
			}
			var micros sql.NullInt64
			if priced.Micros != nil {
				micros = sql.NullInt64{Int64: *priced.Micros, Valid: true}
			}
			if _, uErr := tx.ExecContext(ctx, updQ, schedID, string(priced.Status), priced.Currency, micros, it.id); uErr != nil {
				_ = tx.Rollback()
				return totalUpdated, uErr
			}
		}
		if cErr := tx.Commit(); cErr != nil {
			return totalUpdated, cErr
		}
		totalUpdated += int64(len(todo))
		if len(todo) < chunkSize {
			break
		}
	}
	if totalUpdated > 0 {
		// P0.2 / P1: Retention-safe rebuild AND propagate rebuild failures!
		if rErr := s.rebuildRollupsFromBucket(ctx, 0); rErr != nil {
			return totalUpdated, rErr
		}
	}
	return totalUpdated, nil
}

func (s *Server) handleListClientIdentities(w http.ResponseWriter, r *http.Request) {
	rows, err := s.store.SQL.QueryContext(r.Context(), `
		SELECT id, identity_group_id, client_key_hash, key_label, COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''), team, environment, cost_centre, status
		FROM client_identities ORDER BY effective_from DESC
	`)
	if err != nil {
		internalError(w, "list identities", err)
		return
	}
	defer rows.Close()
	out := []ClientIdentityDTO{}
	for rows.Next() {
		var ci ClientIdentityDTO
		if err := rows.Scan(&ci.ID, &ci.IdentityGroupID, &ci.ClientKeyHash, &ci.KeyLabel, &ci.HarnessID, &ci.ProjectID, &ci.AgentID, &ci.Team, &ci.Environment, &ci.CostCentre, &ci.Status); err == nil {
			out = append(out, ci)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"identities": out})
}

func (s *Server) handleUpsertClientIdentity(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var dto ClientIdentityDTO
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&dto); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if id != "" {
		dto.ID = id
	}
	if dto.ID == "" || dto.ClientKeyHash == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "id and client_key_hash are required"})
		return
	}
	decoded, hexErr := hex.DecodeString(dto.ClientKeyHash)
	if hexErr != nil || len(decoded) != 32 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "client_key_hash must be a valid 64-character hex HMAC-SHA256 digest; use POST /api/v1/client-identities/hash"})
		return
	}
	dto.ClientKeyHash = strings.ToLower(dto.ClientKeyHash)
	if dto.IdentityGroupID == "" {
		dto.IdentityGroupID = dto.ID
	}
	if dto.Status == "" {
		dto.Status = "active"
	}
	now := time.Now().UnixMilli()
	ctx := r.Context()
	if dto.HarnessID != "" {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(s.ignoreInsert(`INSERT INTO harnesses(id, display_name, category) VALUES(?, ?, 'coding_cli')`)), dto.HarnessID, dto.HarnessID)
	}
	if dto.ProjectID != "" {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(s.ignoreInsert(`INSERT INTO projects(id, display_name) VALUES(?, ?)`)), dto.ProjectID, dto.ProjectID)
	}
	if dto.AgentID != "" {
		_, _ = s.store.SQL.ExecContext(ctx, s.store.Rebind(s.ignoreInsert(`INSERT INTO agents(id, display_name) VALUES(?, ?)`)), dto.AgentID, dto.AgentID)
	}

	var hNull, pNull, aNull sql.NullString
	if dto.HarnessID != "" {
		hNull = sql.NullString{String: dto.HarnessID, Valid: true}
	}
	if dto.ProjectID != "" {
		pNull = sql.NullString{String: dto.ProjectID, Valid: true}
	}
	if dto.AgentID != "" {
		aNull = sql.NullString{String: dto.AgentID, Valid: true}
	}

	// 11.3: Look up existing identity by client_key_hash so rebinding the same key
	// updates the existing row cleanly instead of failing on UNIQUE(client_key_hash).
	var existingID string
	if err := s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`
		SELECT id FROM client_identities WHERE client_key_hash = ? LIMIT 1
	`), dto.ClientKeyHash).Scan(&existingID); err == nil && existingID != "" {
		dto.ID = existingID
	}

	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO client_identities(id, identity_group_id, client_key_hash, key_label, harness_id, project_id, agent_id, team, environment, cost_centre, status, effective_from)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			identity_group_id=excluded.identity_group_id, client_key_hash=excluded.client_key_hash,
			key_label=excluded.key_label, harness_id=excluded.harness_id, project_id=excluded.project_id,
			agent_id=excluded.agent_id, team=excluded.team, environment=excluded.environment,
			cost_centre=excluded.cost_centre, status=excluded.status
	`), dto.ID, dto.IdentityGroupID, dto.ClientKeyHash, dto.KeyLabel, hNull, pNull, aNull, dto.Team, dto.Environment, dto.CostCentre, dto.Status, now)
	if err != nil {
		internalError(w, "upsert identity", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleDeleteClientIdentity(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`DELETE FROM client_identities WHERE id = ?`), id)
	if err != nil {
		internalError(w, "delete identity", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

func (s *Server) handleHashClientKey(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RawKey string `json:"raw_key"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	if strings.TrimSpace(body.RawKey) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "raw_key is required"})
		return
	}
	hash := engine.HMACKeyHash(s.cfg.HMACSalt, body.RawKey)
	writeJSON(w, http.StatusOK, map[string]any{"client_key_hash": hash})
}

func (s *Server) handleListAlerts(w http.ResponseWriter, r *http.Request) {
	rows, err := s.store.SQL.QueryContext(r.Context(), `
		SELECT id, rule_id, triggered_at, severity, title, detail_json
		FROM alert_events WHERE resolved_at IS NULL ORDER BY triggered_at DESC LIMIT 50
	`)
	if err != nil {
		internalError(w, "list alerts", err)
		return
	}
	defer rows.Close()
	alerts := []map[string]any{}
	for rows.Next() {
		var id, ruleID, sev, title, det string
		var ts int64
		if err := rows.Scan(&id, &ruleID, &ts, &sev, &title, &det); err == nil {
			alerts = append(alerts, map[string]any{
				"id": id, "rule_id": ruleID, "triggered_at_ms": ts, "severity": sev, "title": title, "detail": det,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"alerts": alerts})
}

func (s *Server) handleBackup(w http.ResponseWriter, r *http.Request) {
	if s.store.Driver != "sqlite" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":  fmt.Sprintf("SQLite online backup is unavailable for DB_DRIVER=%s; use pg_dump or external replication.", s.store.Driver),
			"driver": s.store.Driver,
		})
		return
	}
	randBuf := make([]byte, 4)
	_, _ = rand.Read(randBuf)
	createdAt := time.Now().UTC()
	name := fmt.Sprintf("analytics-backup-%s-%s.db", createdAt.Format("20060102-150405"), hex.EncodeToString(randBuf))
	savedName, err := s.store.BackupSQLite(r.Context(), s.cfg.BackupDir, name)
	if err != nil {
		log.Printf("analytics: backup failed: %v", err)
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "backup failed or already in progress"})
		return
	}
	var sizeBytes int64
	if st, statErr := os.Stat(filepath.Join(s.cfg.BackupDir, savedName)); statErr == nil {
		sizeBytes = st.Size()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"backup_file":      savedName,
		"driver":           s.store.Driver,
		"created_at_ms":    createdAt.UnixMilli(),
		"size_bytes":       sizeBytes,
		"persistence_note": "Local server snapshot inside BACKUP_DIR. Verify persistent volume mounts or off-host replication (e.g. R2/Litestream) for durability across container replacements.",
	})
}

func (s *Server) handleIssueSSETicket(w http.ResponseWriter, _ *http.Request) {
	ticket, err := s.issueSSETicket()
	if err != nil {
		if err.Error() == "ticket_cap_exceeded" {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many pending stream tickets"})
			return
		}
		internalError(w, "issue SSE ticket", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ticket": ticket, "expires_in_seconds": int(sseTicketTTL.Seconds())})
}

func (s *Server) handleLiveSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	s.sseMu.Lock()
	if len(s.sseClients) >= maxSSEClients {
		s.sseMu.Unlock()
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "maximum live stream connections reached"})
		return
	}
	ch := make(chan []byte, 64)
	s.sseClients[ch] = struct{}{}
	s.sseMu.Unlock()

	defer func() {
		s.sseMu.Lock()
		delete(s.sseClients, ch)
		s.sseMu.Unlock()
		close(ch)
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	_, _ = fmt.Fprintf(w, ": connected\n\n")
	flusher.Flush()

	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.shutdownCh:
			return
		case <-ping.C:
			_, _ = fmt.Fprintf(w, ": keepalive\n\n")
			flusher.Flush()
		case payload := <-ch:
			_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
			flusher.Flush()
		}
	}
}

func (s *Server) broadcastSSE(payload map[string]any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	s.sseMu.RLock()
	defer s.sseMu.RUnlock()
	for ch := range s.sseClients {
		select {
		case ch <- raw:
		default:
		}
	}
}

// --- Helpers ---

type sqlExecer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func (s *Server) ignoreInsert(q string) string {
	if s.store.Driver == "sqlite" {
		return strings.Replace(q, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
	}
	return q + " ON CONFLICT DO NOTHING"
}

func (s *Server) ensureProxyInstance(ctx context.Context, exec sqlExecer, id, mode string, now int64) {
	_, _ = exec.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO proxy_instances(id, display_name, collection_mode, first_seen_at, last_seen_at)
		VALUES(?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at, collection_mode = excluded.collection_mode
	`), id, id, mode, now, now)
}

func (s *Server) ensureProvider(ctx context.Context, exec sqlExecer, provID string, now int64) {
	sem := string(engine.ProviderSemantics(provID))
	_, _ = exec.ExecContext(ctx, s.store.Rebind(s.ignoreInsert(`
		INSERT INTO providers(id, display_name, token_semantics, billing_model, created_at)
		VALUES(?, ?, ?, 'payg', ?)
	`)), provID, provID, sem, now)
}

func (s *Server) loadSubscriptions(ctx context.Context, includeArchived bool) []SubscriptionDTO {
	q := `
		SELECT id, name, provider_id, plan_name, billing_mode, currency, recurring_micros, overage_micros,
		       billing_frequency, COALESCE(billing_anchor_day,1), activated_at, cancelled_at, archived_at,
		       cost_provenance, allocation_method, labels_json
		FROM subscriptions`
	if !includeArchived {
		q += ` WHERE archived_at IS NULL`
	}
	q += ` ORDER BY name ASC`
	rows, err := s.store.SQL.QueryContext(ctx, q)
	if err != nil {
		return []SubscriptionDTO{}
	}
	defer rows.Close()
	out := []SubscriptionDTO{}
	for rows.Next() {
		var dto SubscriptionDTO
		var cancel, archived sql.NullInt64
		var labelsStr string
		if err := rows.Scan(&dto.ID, &dto.Name, &dto.ProviderID, &dto.PlanName, &dto.BillingMode, &dto.Currency,
			&dto.MonthlyFeeMicros, &dto.OverageMicros, &dto.BillingFrequency, &dto.BillingAnchorDay,
			&dto.ActivatedAtMs, &cancel, &archived, &dto.CostProvenance, &dto.AllocationMethod, &labelsStr); err == nil {
			if cancel.Valid {
				v := cancel.Int64
				dto.CancelledAtMs = &v
			}
			if archived.Valid {
				v := archived.Int64
				dto.ArchivedAtMs = &v
			}
			dto.Labels = map[string]string{}
			_ = json.Unmarshal([]byte(labelsStr), &dto.Labels)
			out = append(out, dto)
		}
	}
	return out
}

func (s *Server) loadSubscriptionBillingModes(ctx context.Context) map[string]string {
	subs := s.loadSubscriptions(ctx, true)
	out := make(map[string]string, len(subs))
	for _, sub := range subs {
		out[sub.ID] = sub.BillingMode
	}
	return out
}

func (s *Server) loadBillingPeriodsBySubscription(ctx context.Context) map[string][]engine.BillingPeriodRecord {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT bp.id, bp.subscription_id, bp.period_start, bp.period_end, bp.status, bp.currency,
		       bp.base_fee_micros, bp.overage_micros, bp.confirmed_total_micros,
		       COALESCE((
		           SELECT SUM(sc.amount_micros) FROM subscription_charges sc
		           WHERE sc.billing_period_id = bp.id AND sc.provenance = 'confirmed'
		       ), 0),
		       (
		           SELECT COUNT(*) FROM subscription_charges sc
		           WHERE sc.billing_period_id = bp.id AND sc.provenance = 'confirmed'
		       )
		FROM billing_periods bp
		ORDER BY bp.period_start ASC
	`)
	out := map[string][]engine.BillingPeriodRecord{}
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var rec engine.BillingPeriodRecord
		var conf sql.NullInt64
		if err := rows.Scan(&rec.ID, &rec.SubscriptionID, &rec.PeriodStart, &rec.PeriodEnd, &rec.Status, &rec.Currency,
			&rec.BaseFeeMicros, &rec.OverageMicros, &conf, &rec.ConfirmedChargesSum, &rec.ConfirmedChargesCount); err == nil {
			if conf.Valid {
				v := conf.Int64
				rec.ConfirmedTotalMicros = &v
			}
			out[rec.SubscriptionID] = append(out[rec.SubscriptionID], rec)
		}
	}
	return out
}

const quotaStaleAfterMs = int64(30 * 60 * 1000) // 30 minutes without refresh -> stale

func (s *Server) loadLatestQuotasBySubscription(ctx context.Context) map[string][]QuotaSnapshotDTO {
	nowMs := s.nowMs()
	// Select the latest valid observation per (upstream_account_id, window_kind, unit_label, model_scope),
	// ordered deterministically by event time (observed_at DESC), source_event_id DESC, then id DESC.
	// Newer malformed/unknown observations never overwrite a valid observation.
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT q.id, COALESCE(ua.proxy_instance_id,''), q.upstream_account_id, COALESCE(q.subscription_id,''),
		       COALESCE(sub.name,''), COALESCE(ua.provider_id,''), COALESCE(ua.account_label,''),
		       COALESCE(ua.auth_id,''), COALESCE(ua.auth_index,''),
		       q.observed_at, q.window_kind,
		       q.model_scope, q.provenance, q.utilization_pct, q.remaining_units, q.limit_units,
		       COALESCE(q.unit_label,''), q.resets_at, q.rate_limited,
		       COALESCE(q.window_status,''), COALESCE(q.plan_type,''), q.window_seconds, q.source_event_id
		FROM quota_snapshots q
		LEFT JOIN upstream_accounts ua ON ua.id = q.upstream_account_id
		LEFT JOIN subscriptions sub ON sub.id = q.subscription_id
		ORDER BY q.observed_at DESC, COALESCE(q.source_event_id, 0) DESC, q.id DESC
	`)
	out := map[string][]QuotaSnapshotDTO{}
	if err != nil {
		return out
	}
	defer rows.Close()

	type quotaKey struct {
		acct, window, unit, scope string
	}
	validBest := map[quotaKey]QuotaSnapshotDTO{}
	unknownBest := map[quotaKey]QuotaSnapshotDTO{}
	keyOrder := []quotaKey{}
	keySeen := map[quotaKey]bool{}

	for rows.Next() {
		var dto QuotaSnapshotDTO
		var util sql.NullFloat64
		var rem, lim, rst, winSec, srcEv sql.NullInt64
		var rl int
		if err := rows.Scan(
			&dto.ID, &dto.ProxyInstanceID, &dto.UpstreamAccountID, &dto.SubscriptionID,
			&dto.SubscriptionName, &dto.ProviderID, &dto.AccountLabel,
			&dto.AuthID, &dto.AuthIndex,
			&dto.ObservedAtMs, &dto.WindowKind,
			&dto.ModelScope, &dto.Provenance, &util, &rem, &lim,
			&dto.UnitLabel, &rst, &rl,
			&dto.WindowStatus, &dto.PlanType, &winSec, &srcEv,
		); err != nil {
			continue
		}
		k := quotaKey{
			acct:   dto.UpstreamAccountID,
			window: dto.WindowKind,
			unit:   dto.UnitLabel,
			scope:  dto.ModelScope,
		}
		if !keySeen[k] {
			keySeen[k] = true
			keyOrder = append(keyOrder, k)
		}
		if util.Valid && !math.IsNaN(util.Float64) && !math.IsInf(util.Float64, 0) && util.Float64 >= 0 && util.Float64 <= 100 {
			u := util.Float64
			r := math.Round((100.0-u)*100.0) / 100.0
			if r < 0 {
				r = 0
			}
			if r > 100 {
				r = 100
			}
			dto.UtilizationPct = &u
			dto.RemainingPct = &r
		}
		if rem.Valid {
			v := rem.Int64
			dto.RemainingUnits = &v
		}
		if lim.Valid {
			v := lim.Int64
			dto.LimitUnits = &v
		}
		if rst.Valid {
			v := rst.Int64
			dto.ResetsAtMs = &v
		}
		if winSec.Valid {
			v := winSec.Int64
			dto.WindowSeconds = &v
		}
		if srcEv.Valid {
			v := srcEv.Int64
			dto.SourceEventID = &v
		}
		dto.RateLimited = rl != 0
		dto.AgeMs = nowMs - dto.ObservedAtMs
		if dto.AgeMs < 0 {
			dto.AgeMs = 0
		}
		dto.IsExpired = dto.ResetsAtMs != nil && *dto.ResetsAtMs <= nowMs
		dto.IsStale = !dto.IsExpired && dto.AgeMs > quotaStaleAfterMs

		isValidObs := dto.UtilizationPct != nil || dto.RemainingUnits != nil
		if isValidObs {
			if _, exists := validBest[k]; !exists {
				validBest[k] = dto
			}
		} else {
			if _, exists := unknownBest[k]; !exists {
				unknownBest[k] = dto
			}
		}
	}

	for _, k := range keyOrder {
		dto, ok := validBest[k]
		if !ok {
			dto = unknownBest[k]
		}
		subKey := dto.SubscriptionID
		if subKey == "" {
			subKey = "_unassigned"
		}
		out[subKey] = append(out[subKey], dto)
	}
	return out
}

func (s *Server) loadPricingSchedules(ctx context.Context) []engine.PricingSchedule {
	out, err := s.loadPricingSchedulesErr(ctx)
	if err != nil {
		return nil
	}
	return out
}

func (s *Server) loadPricingSchedulesErr(ctx context.Context) ([]engine.PricingSchedule, error) {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT id, provider_id, model_id, COALESCE(source_provider_id,''), COALESCE(source_model_id,''),
		       COALESCE(match_reason,'exact_canonical'), COALESCE(unit,'usd_per_1m_tokens'),
		       service_tier, context_tier_min_tokens, currency,
		       input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
		       cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
		       effective_from, effective_to, pricing_source, COALESCE(version,1),
		       observed_at, validated_at, COALESCE(is_legacy_baseline,0),
		       COALESCE(cache_read_supported,0), COALESCE(cache_write_5m_supported,1), COALESCE(cache_write_1h_supported,1),
		       COALESCE(reasoning_rate_mode,'included_in_output'), COALESCE(unsupported_dimensions_json,'[]'),
		       COALESCE(status,'active'), notes
		FROM pricing_schedules ORDER BY effective_from DESC, version DESC, id DESC
	`)
	if err != nil {
		return nil, fmt.Errorf("load pricing schedules: %w", err)
	}
	defer rows.Close()
	var out []engine.PricingSchedule
	for rows.Next() {
		var sc engine.PricingSchedule
		var reas, effTo, obsAt, valAt sql.NullInt64
		var isLeg, crSup, cw5Sup, cw1Sup int
		var unsupJSON string
		if err := rows.Scan(
			&sc.ID, &sc.ProviderID, &sc.ModelID, &sc.SourceProviderID, &sc.SourceModelID,
			&sc.MatchReason, &sc.Unit,
			&sc.ServiceTier, &sc.ContextTierMinTokens, &sc.Currency,
			&sc.InputMicrosPer1M, &sc.OutputMicrosPer1M, &sc.CacheReadMicrosPer1M,
			&sc.CacheWrite5mMicrosPer1M, &sc.CacheWrite1hMicrosPer1M, &reas,
			&sc.EffectiveFrom, &effTo, &sc.PricingSource, &sc.Version,
			&obsAt, &valAt, &isLeg,
			&crSup, &cw5Sup, &cw1Sup, &sc.ReasoningRateMode, &unsupJSON, &sc.Status, &sc.Notes,
		); err != nil {
			return nil, fmt.Errorf("scan pricing schedule: %w", err)
		}
		if reas.Valid {
			v := reas.Int64
			sc.ReasoningMicrosPer1M = &v
		}
		if effTo.Valid {
			v := effTo.Int64
			sc.EffectiveTo = &v
		}
		if obsAt.Valid {
			v := obsAt.Int64
			sc.ObservedAt = &v
		}
		if valAt.Valid {
			v := valAt.Int64
			sc.ValidatedAt = &v
		}
		sc.IsLegacyBaseline = isLeg != 0
		sc.CacheReadSupported = crSup != 0
		sc.CacheWrite5mSupported = cw5Sup != 0
		sc.CacheWrite1hSupported = cw1Sup != 0
		_ = json.Unmarshal([]byte(unsupJSON), &sc.UnsupportedDimensions)
		out = append(out, sc)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate pricing schedules: %w", err)
	}
	return out, nil
}

func (s *Server) loadClientIdentitiesByHash(ctx context.Context) map[string]ClientIdentityDTO {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT id, identity_group_id, client_key_hash, key_label, COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''), team, environment, cost_centre, status
		FROM client_identities WHERE status != 'revoked'
	`)
	if err != nil {
		return map[string]ClientIdentityDTO{}
	}
	defer rows.Close()
	out := map[string]ClientIdentityDTO{}
	for rows.Next() {
		var ci ClientIdentityDTO
		if err := rows.Scan(&ci.ID, &ci.IdentityGroupID, &ci.ClientKeyHash, &ci.KeyLabel, &ci.HarnessID, &ci.ProjectID, &ci.AgentID, &ci.Team, &ci.Environment, &ci.CostCentre, &ci.Status); err == nil {
			out[ci.ClientKeyHash] = ci
		}
	}
	return out
}

func isBetterSchedule(cand, best *engine.PricingSchedule, serviceTier string) bool {
	if best == nil {
		return true
	}
	candOverride := cand.PricingSource == "custom_override"
	bestOverride := best.PricingSource == "custom_override"
	if candOverride != bestOverride {
		return candOverride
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
	return cand.ID > best.ID
}

func matchSchedule(schedules []engine.PricingSchedule, providerID, modelID, serviceTier string, inputTokens, requestedAtMs int64) *engine.PricingSchedule {
	var best *engine.PricingSchedule
	for i := range schedules {
		sc := &schedules[i]
		if !strings.EqualFold(sc.ProviderID, providerID) || !strings.EqualFold(sc.ModelID, modelID) {
			continue
		}
		if sc.EffectiveFrom > requestedAtMs {
			continue
		}
		if sc.EffectiveTo != nil && *sc.EffectiveTo < requestedAtMs {
			continue
		}
		if sc.ContextTierMinTokens > inputTokens {
			continue
		}
		if sc.ServiceTier != serviceTier && sc.ServiceTier != "standard" {
			continue
		}
		if isBetterSchedule(sc, best, serviceTier) {
			best = sc
		}
	}
	return best
}

func parseInt64Query(r *http.Request, key string, fallback int64) int64 {
	v := strings.TrimSpace(r.URL.Query().Get(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return fallback
	}
	return n
}

func internalError(w http.ResponseWriter, op string, err error) {
	log.Printf("analytics: %s error: %v", op, err)
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "internal server error"})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
