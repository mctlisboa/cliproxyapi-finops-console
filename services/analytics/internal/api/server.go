package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"math/big"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cliproxyapi-finops/analytics/internal/collector"
	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
	"github.com/cliproxyapi-finops/analytics/internal/engine"
)

const (
	ServiceVersion  = "1.0.0"
	maxSSEClients   = 100
	maxSSETickets   = 1024
	sseTicketTTL    = 30 * time.Second
	maxSummaryRows  = 250_000
	latencyCapCount = 20_000
)

type Server struct {
	cfg        config.Config
	store      *db.Store
	mux        *http.ServeMux
	shutdownCh chan struct{}

	sseMu      sync.RWMutex
	sseClients map[chan []byte]struct{}

	ticketMu   sync.Mutex
	sseTickets map[string]time.Time
}

func NewServer(cfg config.Config, store *db.Store) *Server {
	s := &Server{
		cfg:        cfg,
		store:      store,
		mux:        http.NewServeMux(),
		shutdownCh: make(chan struct{}),
		sseClients: make(map[chan []byte]struct{}),
		sseTickets: make(map[string]time.Time),
	}
	s.registerRoutes()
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
	// Unauthenticated liveness probe (minimal payload, zero operational metadata leakage)
	s.mux.HandleFunc("GET /api/v1/health", s.handleLiveness)
	// Authenticated operational health & collector status
	s.mux.HandleFunc("GET /api/v1/status", s.handleStatus)

	s.mux.HandleFunc("POST /api/v1/ingest/usage-batch", s.handleIngestBatch)
	s.mux.HandleFunc("POST /api/v1/ingest/heartbeat", s.handleHeartbeat)
	s.mux.HandleFunc("GET /api/v1/summary", s.handleSummary)
	s.mux.HandleFunc("GET /api/v1/requests", s.handleListRequests)

	s.mux.HandleFunc("GET /api/v1/subscriptions", s.handleListSubscriptions)
	s.mux.HandleFunc("PUT /api/v1/subscriptions/{id}", s.handleUpsertSubscription)
	s.mux.HandleFunc("DELETE /api/v1/subscriptions/{id}", s.handleDeleteSubscription)

	s.mux.HandleFunc("GET /api/v1/pricing", s.handleListPricing)
	s.mux.HandleFunc("PUT /api/v1/pricing/{id}", s.handleUpsertPricing)
	s.mux.HandleFunc("DELETE /api/v1/pricing/{id}", s.handleDeletePricing)
	s.mux.HandleFunc("POST /api/v1/pricing/reprice", s.handleReprice)

	s.mux.HandleFunc("GET /api/v1/client-identities", s.handleListClientIdentities)
	s.mux.HandleFunc("PUT /api/v1/client-identities/{id}", s.handleUpsertClientIdentity)
	s.mux.HandleFunc("DELETE /api/v1/client-identities/{id}", s.handleDeleteClientIdentity)
	s.mux.HandleFunc("POST /api/v1/client-identities/hash", s.handleHashClientKey)

	s.mux.HandleFunc("GET /api/v1/alerts", s.handleListAlerts)
	s.mux.HandleFunc("POST /api/v1/backup", s.handleBackup)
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
	ProxyInstanceID   string  `json:"proxy_instance_id"`
	CollectorKind     string  `json:"collector_kind"`
	CollectorVersion  string  `json:"collector_version"`
	Status            string  `json:"status"`
	BufferDepth       int     `json:"buffer_depth"`
	SpoolBytes        int64   `json:"spool_bytes"`
	EventsAccepted    int64   `json:"events_accepted"`
	EventsDropped     int64   `json:"events_dropped"`
	AvgCallbackUs     float64 `json:"avg_callback_us"`
	LastError         string  `json:"last_error"`
	LosslessGuarantee bool    `json:"lossless_guarantee"`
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
	CostProvenance   string            `json:"cost_provenance"`
	AllocationMethod string            `json:"allocation_method"`
	Labels           map[string]string `json:"labels"`
}

type PricingScheduleDTO struct {
	ID                      string `json:"id"`
	ProviderID              string `json:"provider_id"`
	ModelID                 string `json:"model_id"`
	ServiceTier             string `json:"service_tier"`
	ContextTierMinTokens    int64  `json:"context_tier_min_tokens"`
	Currency                string `json:"currency"`
	InputMicrosPer1M        int64  `json:"input_micros_per_1m"`
	OutputMicrosPer1M       int64  `json:"output_micros_per_1m"`
	CacheReadMicrosPer1M    int64  `json:"cache_read_micros_per_1m"`
	CacheWrite5mMicrosPer1M int64  `json:"cache_write_5m_micros_per_1m"`
	CacheWrite1hMicrosPer1M int64  `json:"cache_write_1h_micros_per_1m"`
	ReasoningMicrosPer1M    *int64 `json:"reasoning_micros_per_1m"`
	EffectiveFromMs         int64  `json:"effective_from_ms"`
	EffectiveToMs           *int64 `json:"effective_to_ms"`
	PricingSource           string `json:"pricing_source"`
	Notes                   string `json:"notes"`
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

// --- Handlers ---

func (s *Server) handleLiveness(w http.ResponseWriter, r *http.Request) {
	if err := s.store.SQL.PingContext(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "degraded"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var totalEvents int64
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT COUNT(*) FROM usage_events`).Scan(&totalEvents)
	var lastIngested sql.NullInt64
	_ = s.store.SQL.QueryRowContext(ctx, `SELECT MAX(ingested_at) FROM usage_events`).Scan(&lastIngested)

	type collectorRow struct {
		ProxyInstanceID   string  `json:"proxy_instance_id"`
		CollectorKind     string  `json:"collector_kind"`
		Status            string  `json:"status"`
		ReportedAtMs      int64   `json:"reported_at_ms"`
		BufferDepth       int     `json:"buffer_depth"`
		SpoolBytes        int64   `json:"spool_bytes"`
		EventsAccepted    int64   `json:"events_accepted"`
		EventsDropped     int64   `json:"events_dropped"`
		AvgCallbackUs     float64 `json:"avg_callback_us"`
		LosslessGuarantee bool    `json:"lossless_guarantee"`
	}
	collectors := []collectorRow{}
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT h.proxy_instance_id, h.collector_kind, h.status, h.reported_at, h.buffer_depth, h.spool_bytes, h.events_accepted, h.events_dropped, h.avg_callback_us, h.lossless_guarantee
		FROM collector_heartbeats h
		INNER JOIN (
			SELECT proxy_instance_id, MAX(id) AS max_id
			FROM collector_heartbeats
			GROUP BY proxy_instance_id
		) latest ON h.id = latest.max_id
		ORDER BY h.reported_at DESC
	`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var cr collectorRow
			var lg int
			if scanErr := rows.Scan(&cr.ProxyInstanceID, &cr.CollectorKind, &cr.Status, &cr.ReportedAtMs, &cr.BufferDepth, &cr.SpoolBytes, &cr.EventsAccepted, &cr.EventsDropped, &cr.AvgCallbackUs, &lg); scanErr == nil {
				cr.LosslessGuarantee = lg != 0
				collectors = append(collectors, cr)
			}
		}
	}

	var lastPtr *int64
	if lastIngested.Valid {
		v := lastIngested.Int64
		lastPtr = &v
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":              "ok",
		"version":             ServiceVersion,
		"db_driver":           s.store.Driver,
		"db_size_bytes":       s.store.DBFileSize(),
		"total_events":        totalEvents,
		"last_ingested_at_ms": lastPtr,
		"hmac_salt_ephemeral": s.cfg.HMACSaltEphemeral,
		"collectors":          collectors,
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
	now := time.Now().UnixMilli()
	ctx := r.Context()
	s.ensureProxyInstance(ctx, s.store.SQL, req.ProxyInstanceID, req.CollectorKind, now)

	lg := 0
	if req.LosslessGuarantee {
		lg = 1
	}
	_, err := s.store.SQL.ExecContext(ctx, s.store.Rebind(`
		INSERT INTO collector_heartbeats(proxy_instance_id, collector_kind, collector_version, reported_at, status, buffer_depth, spool_bytes, events_accepted, events_dropped, avg_callback_us, last_error, lossless_guarantee)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`), req.ProxyInstanceID, req.CollectorKind, req.CollectorVersion, now, req.Status, req.BufferDepth, req.SpoolBytes, req.EventsAccepted, req.EventsDropped, req.AvgCallbackUs, req.LastError, lg)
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

func (s *Server) IngestEvents(ctx context.Context, defaultInstance, defaultSource string, events []IngestUsageEvent) (accepted, dedup, rejected int, err error) {
	if len(events) == 0 {
		return 0, 0, 0, nil
	}
	now := time.Now().UnixMilli()
	schedules := s.loadPricingSchedules(ctx)
	identities := s.loadClientIdentitiesByHash(ctx)
	subByProvider := s.loadDefaultSubByProvider(ctx)

	tx, err := s.store.SQL.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	seenInstances := map[string]bool{}
	seenProviders := map[string]bool{}
	var broadcasts []map[string]any

	insertQ := `
		INSERT INTO usage_events(
			proxy_instance_id, request_id, trace_id, selection_id, session_id_hash,
			requested_at, ingested_at, collection_source,
			provider_id, executor_type, subscription_id,
			requested_alias, executed_model, response_model, is_substituted, reasoning_effort, service_tier, stream,
			client_key_hash, client_identity_id, harness_id, project_id, agent_id, attribution_status,
			latency_ms, ttft_ms, failed, http_status, failure_category,
			token_quality, input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			output_non_reason_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
			pricing_schedule_id, pricing_status, api_equiv_currency, api_equiv_micros, safe_headers_json
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`
	if s.store.Driver == "sqlite" {
		insertQ = strings.Replace(insertQ, "INSERT INTO ", "INSERT OR IGNORE INTO ", 1)
	} else {
		insertQ = insertQ + " ON CONFLICT(proxy_instance_id, request_id) DO NOTHING"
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

		sched := matchSchedule(schedules, prov, ev.ExecutedModel, tier, breakdown.InputUncachedTokens+breakdown.CacheReadTokens, reqAt)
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

		var subID sql.NullString
		if ev.SubscriptionID != "" {
			subID = sql.NullString{String: ev.SubscriptionID, Valid: true}
		} else if defSub, ok := subByProvider[prov]; ok {
			subID = sql.NullString{String: defSub, Valid: true}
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
		var apiMicrosVal sql.NullInt64
		if priced.Micros != nil {
			apiMicrosVal = sql.NullInt64{Int64: *priced.Micros, Valid: true}
		}

		res, execErr := tx.ExecContext(ctx, insertQ,
			instID, ev.RequestID, ev.TraceID, ev.SelectionID, ev.SessionIDHash,
			reqAt, now, src,
			prov, ev.ExecutorType, subID,
			ev.RequestedAlias, ev.ExecutedModel, ev.ResponseModel, isSubst, effort, tier, streamInt,
			ev.ClientKeyHash, clientIdentID, harnessID, projectID, agentID, attrStatus,
			ev.LatencyMs, ttftVal, failedInt, httpStatus, ev.FailureCategory,
			string(breakdown.Quality), breakdown.InputUncachedTokens, breakdown.CacheReadTokens, breakdown.CacheWrite5mTokens, breakdown.CacheWrite1hTokens,
			breakdown.OutputNonReasonTokens, breakdown.ReasoningTokens, breakdown.UnclassifiedTokens, breakdown.TotalTokens,
			schedIDVal, string(priced.Status), priced.Currency, apiMicrosVal, string(headersJSON),
		)
		if execErr != nil {
			return accepted, dedup, rejected, execErr
		}
		rowsAffected, _ := res.RowsAffected()
		if rowsAffected == 0 {
			dedup++
			continue
		}
		accepted++

		broadcasts = append(broadcasts, map[string]any{
			"request_id":         ev.RequestID,
			"requested_at_ms":    reqAt,
			"provider_id":        prov,
			"executed_model":     ev.ExecutedModel,
			"harness_id":         harnessID.String,
			"project_id":         projectID.String,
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

	if err := tx.Commit(); err != nil {
		return 0, dedup, rejected, err
	}
	for _, b := range broadcasts {
		s.broadcastSSE(b)
	}
	return accepted, dedup, rejected, nil
}

func prorateSubscriptionMicros(sub SubscriptionDTO, windowMs int64) int64 {
	if sub.BillingMode == "payg_metered" {
		return sub.OverageMicros
	}
	const dayMs int64 = 24 * 3600 * 1000
	if windowMs < dayMs {
		windowMs = dayMs
	}
	var periodDays int64 = 30
	switch strings.ToLower(sub.BillingFrequency) {
	case "annual", "yearly":
		periodDays = 365
	case "weekly":
		periodDays = 7
	}
	periodMs := periodDays * dayMs
	// Exact half-up big.Int proration: round(recurring_micros * windowMs / periodMs) + flat overage_micros
	num := new(big.Int).Mul(big.NewInt(sub.MonthlyFeeMicros), big.NewInt(windowMs))
	den := big.NewInt(periodMs)
	half := new(big.Int).Quo(den, big.NewInt(2))
	num.Add(num, half)
	prorated := new(big.Int).Quo(num, den).Int64()
	return prorated + sub.OverageMicros
}

func (s *Server) handleSummary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now().UnixMilli()
	startMs := parseInt64Query(r, "start_ms", now-30*24*3600*1000)
	endMs := parseInt64Query(r, "end_ms", now)
	if endMs <= startMs {
		endMs = startMs + 24*3600*1000
	}
	provFilter := r.URL.Query().Get("provider_id")
	subFilter := r.URL.Query().Get("subscription_id")
	harnessFilter := r.URL.Query().Get("harness_id")
	projectFilter := r.URL.Query().Get("project_id")
	allocMethod := r.URL.Query().Get("allocation_method")
	if allocMethod == "" {
		allocMethod = "api_equivalent"
	}

	subs := s.loadSubscriptions(ctx)

	var where []string
	var args []any
	where = append(where, "requested_at >= ?", "requested_at <= ?")
	args = append(args, startMs, endMs)
	if provFilter != "" && provFilter != "all" {
		where = append(where, "provider_id = ?")
		args = append(args, provFilter)
	}
	if subFilter != "" && subFilter != "all" {
		where = append(where, "subscription_id = ?")
		args = append(args, subFilter)
	}
	if harnessFilter != "" && harnessFilter != "all" {
		where = append(where, "harness_id = ?")
		args = append(args, harnessFilter)
	}
	if projectFilter != "" && projectFilter != "all" {
		where = append(where, "project_id = ?")
		args = append(args, projectFilter)
	}

	q := `
		SELECT requested_at, provider_id, COALESCE(subscription_id,''), executed_model,
		       COALESCE(harness_id,'unattributed'), COALESCE(project_id,'unattributed'), COALESCE(agent_id,''),
		       attribution_status, latency_ms, ttft_ms, failed, http_status,
		       input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
		       output_non_reason_tokens, reasoning_tokens, total_tokens,
		       pricing_status, api_equiv_micros
		FROM usage_events
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY requested_at ASC
		LIMIT ` + strconv.Itoa(maxSummaryRows)

	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(q), args...)
	if err != nil {
		internalError(w, "query summary", err)
		return
	}
	defer rows.Close()

	type dayAgg struct {
		Date                  string `json:"date"`
		Requests              int64  `json:"requests"`
		Failed                int64  `json:"failed"`
		RateLimited           int64  `json:"rate_limited"`
		InputUncachedTokens   int64  `json:"input_uncached_tokens"`
		CacheReadTokens       int64  `json:"cache_read_tokens"`
		CacheWriteTokens      int64  `json:"cache_write_tokens"`
		OutputNonReasonTokens int64  `json:"output_non_reason_tokens"`
		ReasoningTokens       int64  `json:"reasoning_tokens"`
		CachedTokens          int64  `json:"cached_tokens"`
		TotalTokens           int64  `json:"total_tokens"`
		APIEquivMicros        int64  `json:"api_equiv_micros"`
	}
	type subHarnessSlice struct {
		HarnessID       string `json:"harness_id"`
		AllocatedMicros int64  `json:"allocated_micros"`
		APIEquivMicros  int64  `json:"api_equiv_micros"`
		SharePct        float64 `json:"share_pct"`
	}
	type subAgg struct {
		ID                 string            `json:"id"`
		Name               string            `json:"name"`
		ProviderID         string            `json:"provider_id"`
		PlanName           string            `json:"plan_name"`
		BillingMode        string            `json:"billing_mode"`
		CostProvenance     string            `json:"cost_provenance"`
		ProratedFeeMicros  int64             `json:"prorated_fee_micros"`
		APIEquivMicros     int64             `json:"api_equiv_micros"`
		NetSavingsMicros   int64             `json:"net_savings_micros"`
		BreakEvenRatio     float64           `json:"break_even_ratio"`
		Requests           int64             `json:"requests"`
		Failed             int64             `json:"failed"`
		TotalTokens        int64             `json:"total_tokens"`
		UnpricedRequests   int64             `json:"unpriced_requests"`
		Underutilized      bool              `json:"underutilized"`
		HarnessAllocations []subHarnessSlice `json:"harness_allocations"`
	}
	type harnessAgg struct {
		HarnessID        string `json:"harness_id"`
		Requests         int64  `json:"requests"`
		Failed           int64  `json:"failed"`
		TotalTokens      int64  `json:"total_tokens"`
		CacheReadTokens  int64  `json:"cache_read_tokens"`
		InputTotalTokens int64  `json:"input_total_tokens"`
		CacheHitPct      float64 `json:"cache_hit_pct"`
		APIEquivMicros   int64  `json:"api_equiv_micros"`
		AllocatedMicros  int64  `json:"allocated_micros"`
		NetSavingsMicros int64  `json:"net_savings_micros"`
		ShareBasisPoints int    `json:"share_basis_points"`
	}
	type projectAgg struct {
		ProjectID       string `json:"project_id"`
		Requests        int64  `json:"requests"`
		TotalTokens     int64  `json:"total_tokens"`
		APIEquivMicros  int64  `json:"api_equiv_micros"`
		AllocatedMicros int64  `json:"allocated_micros"`
	}
	type modelAgg struct {
		ProviderID     string  `json:"provider_id"`
		ModelID        string  `json:"model_id"`
		Requests       int64   `json:"requests"`
		Failed         int64   `json:"failed"`
		TotalTokens    int64   `json:"total_tokens"`
		CacheRead      int64   `json:"cache_read_tokens"`
		InputTotal     int64   `json:"input_total_tokens"`
		Reasoning      int64   `json:"reasoning_tokens"`
		APIEquivMicros int64   `json:"api_equiv_micros"`
		Unpriced       int64   `json:"unpriced_requests"`
		Latencies      []int64 `json:"-"`
		P50LatencyMs   int64   `json:"p50_latency_ms"`
		P95LatencyMs   int64   `json:"p95_latency_ms"`
		CacheHitPct    float64 `json:"cache_hit_pct"`
	}

	var (
		totalReqs, failedReqs, rateLimitReqs, pricedReqs, unpricedReqs, attrReqs int64
		inUncached, cacheRead, cacheWrite, outNonReason, reasoning, totalTokens  int64
		totalAPIEquiv                                                            int64
		latencies                                                                []int64
	)

	days := map[string]*dayAgg{}
	subStats := map[string]*subAgg{}
	harnessStats := map[string]*harnessAgg{}
	projectStats := map[string]*projectAgg{}
	modelStats := map[string]*modelAgg{}
	subHarnessWeights := map[string]map[string]int64{}
	subHarnessApiEquiv := map[string]map[string]int64{}
	subProjectWeights := map[string]map[string]int64{}

	windowMs := endMs - startMs
	for _, sub := range subs {
		if provFilter != "" && provFilter != "all" && sub.ProviderID != provFilter {
			continue
		}
		if subFilter != "" && subFilter != "all" && sub.ID != subFilter {
			continue
		}
		prorated := prorateSubscriptionMicros(sub, windowMs)
		subStats[sub.ID] = &subAgg{
			ID:                 sub.ID,
			Name:               sub.Name,
			ProviderID:         sub.ProviderID,
			PlanName:           sub.PlanName,
			BillingMode:        sub.BillingMode,
			CostProvenance:     sub.CostProvenance,
			ProratedFeeMicros:  prorated,
			HarnessAllocations: []subHarnessSlice{},
		}
		subHarnessWeights[sub.ID] = map[string]int64{}
		subHarnessApiEquiv[sub.ID] = map[string]int64{}
		subProjectWeights[sub.ID] = map[string]int64{}
	}

	for rows.Next() {
		var (
			reqAt, latMs, inU, cR, cW, outNR, reas, totTok                           int64
			provID, subID, modelID, hID, projID, agID, attrStatus, prStatus          string
			failedInt, httpStatus                                                    int
			ttft, apiMicros                                                          sql.NullInt64
		)
		if scanErr := rows.Scan(
			&reqAt, &provID, &subID, &modelID, &hID, &projID, &agID,
			&attrStatus, &latMs, &ttft, &failedInt, &httpStatus,
			&inU, &cR, &cW, &outNR, &reas, &totTok,
			&prStatus, &apiMicros,
		); scanErr != nil {
			continue
		}
		totalReqs++
		if failedInt != 0 {
			failedReqs++
		}
		if httpStatus == 429 {
			rateLimitReqs++
		}
		if attrStatus == "explicit" || attrStatus == "reliably_detected" {
			attrReqs++
		}
		if prStatus == "priced" || prStatus == "failed_zero" {
			pricedReqs++
		} else if prStatus == "unpriced_model" {
			unpricedReqs++
		}
		inUncached += inU
		cacheRead += cR
		cacheWrite += cW
		outNonReason += outNR
		reasoning += reas
		totalTokens += totTok
		if len(latencies) < latencyCapCount {
			latencies = append(latencies, latMs)
		}

		var evCost int64
		if apiMicros.Valid {
			evCost = apiMicros.Int64
			totalAPIEquiv += evCost
		}

		dayKey := time.UnixMilli(reqAt).UTC().Format("2006-01-02")
		d, ok := days[dayKey]
		if !ok {
			d = &dayAgg{Date: dayKey}
			days[dayKey] = d
		}
		d.Requests++
		if failedInt != 0 {
			d.Failed++
		}
		if httpStatus == 429 {
			d.RateLimited++
		}
		d.InputUncachedTokens += inU
		d.CacheReadTokens += cR
		d.CacheWriteTokens += cW
		d.OutputNonReasonTokens += outNR
		d.ReasoningTokens += reas
		d.CachedTokens += cR
		d.TotalTokens += totTok
		d.APIEquivMicros += evCost

		h, ok := harnessStats[hID]
		if !ok {
			h = &harnessAgg{HarnessID: hID}
			harnessStats[hID] = h
		}
		h.Requests++
		if failedInt != 0 {
			h.Failed++
		}
		h.TotalTokens += totTok
		h.CacheReadTokens += cR
		h.InputTotalTokens += inU + cR
		h.APIEquivMicros += evCost

		p, ok := projectStats[projID]
		if !ok {
			p = &projectAgg{ProjectID: projID}
			projectStats[projID] = p
		}
		p.Requests++
		p.TotalTokens += totTok
		p.APIEquivMicros += evCost

		mk := provID + "/" + modelID
		m, ok := modelStats[mk]
		if !ok {
			m = &modelAgg{ProviderID: provID, ModelID: modelID}
			modelStats[mk] = m
		}
		m.Requests++
		if failedInt != 0 {
			m.Failed++
		}
		m.TotalTokens += totTok
		m.CacheRead += cR
		m.InputTotal += inU + cR
		m.Reasoning += reas
		m.APIEquivMicros += evCost
		if prStatus == "unpriced_model" {
			m.Unpriced++
		}
		if len(m.Latencies) < latencyCapCount {
			m.Latencies = append(m.Latencies, latMs)
		}

		if subID != "" {
			if ss, exists := subStats[subID]; exists {
				ss.Requests++
				if failedInt != 0 {
					ss.Failed++
				}
				ss.TotalTokens += totTok
				ss.APIEquivMicros += evCost
				if prStatus == "unpriced_model" {
					ss.UnpricedRequests++
				}
				if ss.BillingMode == "payg_metered" {
					ss.ProratedFeeMicros += evCost
				}
				var weight int64
				switch allocMethod {
				case "tokens":
					weight = totTok
				case "requests":
					if failedInt == 0 {
						weight = 1
					}
				default:
					// api_equivalent: failed/unpriced requests get 0 weight (never coerced)
					weight = evCost
				}
				if weight > 0 {
					subHarnessWeights[subID][hID] += weight
					subProjectWeights[subID][projID] += weight
				}
				subHarnessApiEquiv[subID][hID] += evCost
			}
		}
	}

	var totalActualMicros, totalAllocatedMicros, totalUnallocatedMicros int64

	subList := make([]*subAgg, 0, len(subStats))
	for _, ss := range subStats {
		totalActualMicros += ss.ProratedFeeMicros
		ss.NetSavingsMicros = ss.APIEquivMicros - ss.ProratedFeeMicros
		if ss.ProratedFeeMicros > 0 {
			ss.BreakEvenRatio = float64(ss.APIEquivMicros) / float64(ss.ProratedFeeMicros)
			ss.Underutilized = ss.BillingMode != "payg_metered" && ss.BreakEvenRatio < 0.75
		}
		subList = append(subList, ss)

		weights := subHarnessWeights[ss.ID]
		if len(weights) == 0 {
			totalUnallocatedMicros += ss.ProratedFeeMicros
			continue
		}
		inputs := make([]engine.AllocationInput, 0, len(weights))
		for hk, w := range weights {
			inputs = append(inputs, engine.AllocationInput{Key: hk, Weight: w})
		}
		allocs := engine.AllocateHamilton(ss.ProratedFeeMicros, inputs)
		for _, a := range allocs {
			totalAllocatedMicros += a.AllocatedMicros
			if hs, ok := harnessStats[a.Key]; ok {
				hs.AllocatedMicros += a.AllocatedMicros
			}
			ss.HarnessAllocations = append(ss.HarnessAllocations, subHarnessSlice{
				HarnessID:       a.Key,
				AllocatedMicros: a.AllocatedMicros,
				APIEquivMicros:  subHarnessApiEquiv[ss.ID][a.Key],
				SharePct:        float64(a.ShareBasisPoints) / 100.0,
			})
		}

		pWeights := subProjectWeights[ss.ID]
		if len(pWeights) > 0 {
			pInputs := make([]engine.AllocationInput, 0, len(pWeights))
			for pk, w := range pWeights {
				pInputs = append(pInputs, engine.AllocationInput{Key: pk, Weight: w})
			}
			for _, pa := range engine.AllocateHamilton(ss.ProratedFeeMicros, pInputs) {
				if ps, ok := projectStats[pa.Key]; ok {
					ps.AllocatedMicros += pa.AllocatedMicros
				}
			}
		}
	}
	sort.Slice(subList, func(i, j int) bool { return subList[i].APIEquivMicros > subList[j].APIEquivMicros })

	harnessList := make([]*harnessAgg, 0, len(harnessStats))
	bpInputs := make([]engine.AllocationInput, 0, len(harnessStats))
	for _, h := range harnessStats {
		h.NetSavingsMicros = h.APIEquivMicros - h.AllocatedMicros
		if h.InputTotalTokens > 0 {
			h.CacheHitPct = math.Round(float64(h.CacheReadTokens)*1000.0/float64(h.InputTotalTokens)) / 10.0
		}
		bpInputs = append(bpInputs, engine.AllocationInput{Key: h.HarnessID, Weight: h.AllocatedMicros})
		harnessList = append(harnessList, h)
	}
	// Reconcile harness basis points to exact 10,000 via Hamilton
	for _, bpRow := range engine.AllocateHamilton(totalAllocatedMicros, bpInputs) {
		if hs, ok := harnessStats[bpRow.Key]; ok {
			hs.ShareBasisPoints = bpRow.ShareBasisPoints
		}
	}
	sort.Slice(harnessList, func(i, j int) bool { return harnessList[i].AllocatedMicros > harnessList[j].AllocatedMicros })

	projectList := make([]*projectAgg, 0, len(projectStats))
	for _, p := range projectStats {
		projectList = append(projectList, p)
	}
	sort.Slice(projectList, func(i, j int) bool { return projectList[i].AllocatedMicros > projectList[j].AllocatedMicros })

	modelList := make([]*modelAgg, 0, len(modelStats))
	for _, m := range modelStats {
		m.P50LatencyMs = percentile(m.Latencies, 50)
		m.P95LatencyMs = percentile(m.Latencies, 95)
		if m.InputTotal > 0 {
			m.CacheHitPct = math.Round(float64(m.CacheRead)*1000.0/float64(m.InputTotal)) / 10.0
		}
		modelList = append(modelList, m)
	}
	sort.Slice(modelList, func(i, j int) bool { return modelList[i].TotalTokens > modelList[j].TotalTokens })

	dayList := make([]*dayAgg, 0, len(days))
	for _, d := range days {
		dayList = append(dayList, d)
	}
	sort.Slice(dayList, func(i, j int) bool { return dayList[i].Date < dayList[j].Date })

	pricingCov := 100.0
	attrCov := 100.0
	if totalReqs > 0 {
		pricingCov = math.Round(float64(pricedReqs)*1000.0/float64(totalReqs)) / 10.0
		attrCov = math.Round(float64(attrReqs)*1000.0/float64(totalReqs)) / 10.0
	}

	reconciliationResidual := totalActualMicros - (totalAllocatedMicros + totalUnallocatedMicros)

	writeJSON(w, http.StatusOK, map[string]any{
		"window": map[string]any{
			"start_ms":          startMs,
			"end_ms":            endMs,
			"allocation_method": allocMethod,
		},
		"overview": map[string]any{
			"total_requests":           totalReqs,
			"successful_requests":      totalReqs - failedReqs,
			"failed_requests":          failedReqs,
			"rate_limited_requests":    rateLimitReqs,
			"unpriced_requests":        unpricedReqs,
			"total_tokens":             totalTokens,
			"input_uncached_tokens":    inUncached,
			"cache_read_tokens":        cacheRead,
			"cache_write_tokens":       cacheWrite,
			"output_non_reason_tokens": outNonReason,
			"reasoning_tokens":         reasoning,
			"actual_spend_micros":      totalActualMicros,
			"api_equiv_micros":         totalAPIEquiv,
			"net_savings_micros":       totalAPIEquiv - totalActualMicros,
			"p50_latency_ms":           percentile(latencies, 50),
			"p95_latency_ms":           percentile(latencies, 95),
			"pricing_coverage_pct":     pricingCov,
			"attribution_coverage_pct": attrCov,
		},
		"reconciliation": map[string]any{
			"actual_spend_micros": totalActualMicros,
			"allocated_micros":    totalAllocatedMicros,
			"unallocated_micros":  totalUnallocatedMicros,
			"residual_micros":     reconciliationResidual,
			"reconciled":          reconciliationResidual == 0,
		},
		"daily_series":  dayList,
		"subscriptions": subList,
		"harnesses":     harnessList,
		"projects":      projectList,
		"models":        modelList,
	})
}

func (s *Server) handleListRequests(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now().UnixMilli()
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
	qStr := strings.TrimSpace(r.URL.Query().Get("q"))
	statusFilter := r.URL.Query().Get("status")

	where := []string{"requested_at >= ?", "requested_at <= ?"}
	args := []any{startMs, endMs}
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
		where = append(where, "pricing_status = 'unpriced_model'")
	case "ok":
		where = append(where, "failed = 0")
	}

	whereSQL := strings.Join(where, " AND ")
	var total int64
	_ = s.store.SQL.QueryRowContext(ctx, s.store.Rebind(`SELECT COUNT(*) FROM usage_events WHERE `+whereSQL), args...).Scan(&total)

	argsWithPage := append(append([]any{}, args...), limit, offset)
	rows, err := s.store.SQL.QueryContext(ctx, s.store.Rebind(`
		SELECT request_id, COALESCE(trace_id,''), requested_at, collection_source, provider_id,
		       COALESCE(subscription_id,''), COALESCE(requested_alias,''), executed_model, is_substituted,
		       reasoning_effort, service_tier, stream,
		       COALESCE(harness_id,''), COALESCE(project_id,''), COALESCE(agent_id,''), attribution_status,
		       latency_ms, ttft_ms, failed, http_status, COALESCE(failure_category,''),
		       token_quality, input_uncached_tokens, cache_read_tokens, cache_write_5m_tokens + cache_write_1h_tokens,
		       output_non_reason_tokens, reasoning_tokens, total_tokens,
		       pricing_status, api_equiv_micros, safe_headers_json
		FROM usage_events
		WHERE `+whereSQL+`
		ORDER BY requested_at DESC
		LIMIT ? OFFSET ?
	`), argsWithPage...)
	if err != nil {
		internalError(w, "list requests", err)
		return
	}
	defer rows.Close()

	events := []map[string]any{}
	for rows.Next() {
		var (
			reqID, traceID, src, prov, subID, alias, model, effort, tier, hID, projID, agID, attrSt, failCat, tokQ, prSt, hdrsJSON string
			reqAt, latMs, inU, cR, cW, outNR, reas, totTok                                                                         int64
			isSub, streamInt, failedInt, httpSt                                                                                    int
			ttft, apiM                                                                                                             sql.NullInt64
		)
		if scanErr := rows.Scan(
			&reqID, &traceID, &reqAt, &src, &prov,
			&subID, &alias, &model, &isSub,
			&effort, &tier, &streamInt,
			&hID, &projID, &agID, &attrSt,
			&latMs, &ttft, &failedInt, &httpSt, &failCat,
			&tokQ, &inU, &cR, &cW,
			&outNR, &reas, &totTok,
			&prSt, &apiM, &hdrsJSON,
		); scanErr != nil {
			continue
		}
		var ttftPtr, apiPtr *int64
		if ttft.Valid {
			v := ttft.Int64
			ttftPtr = &v
		}
		if apiM.Valid {
			v := apiM.Int64
			apiPtr = &v
		}
		var safeHdrs map[string]string
		_ = json.Unmarshal([]byte(hdrsJSON), &safeHdrs)
		events = append(events, map[string]any{
			"request_id":               reqID,
			"trace_id":                 traceID,
			"requested_at_ms":          reqAt,
			"collection_source":        src,
			"provider_id":              prov,
			"subscription_id":          subID,
			"requested_alias":          alias,
			"executed_model":           model,
			"is_substituted":           isSub != 0,
			"reasoning_effort":         effort,
			"service_tier":             tier,
			"stream":                   streamInt != 0,
			"harness_id":               hID,
			"project_id":               projID,
			"agent_id":                 agID,
			"attribution_status":       attrSt,
			"latency_ms":               latMs,
			"ttft_ms":                  ttftPtr,
			"failed":                   failedInt != 0,
			"http_status":              httpSt,
			"failure_category":         failCat,
			"token_quality":            tokQ,
			"input_uncached_tokens":    inU,
			"cache_read_tokens":        cR,
			"cache_write_tokens":       cW,
			"output_non_reason_tokens": outNR,
			"reasoning_tokens":         reas,
			"total_tokens":             totTok,
			"pricing_status":           prSt,
			"api_equiv_micros":         apiPtr,
			"safe_headers":             safeHdrs,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"total": total, "events": events})
}

func (s *Server) handleListSubscriptions(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"subscriptions": s.loadSubscriptions(r.Context())})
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
	if dto.AllocationMethod == "" {
		dto.AllocationMethod = "api_equivalent"
	}
	if dto.CostProvenance == "" {
		dto.CostProvenance = "configured_recurring"
	}
	now := time.Now().UnixMilli()
	s.ensureProvider(r.Context(), s.store.SQL, dto.ProviderID, now)
	labelsJSON, _ := json.Marshal(dto.Labels)

	_, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`
		INSERT INTO subscriptions(id, name, provider_id, plan_name, billing_mode, currency, recurring_micros, overage_micros, billing_frequency, billing_anchor_day, activated_at, allocation_method, labels_json, cost_provenance, updated_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name=excluded.name, provider_id=excluded.provider_id, plan_name=excluded.plan_name,
			billing_mode=excluded.billing_mode, currency=excluded.currency, recurring_micros=excluded.recurring_micros,
			overage_micros=excluded.overage_micros, billing_frequency=excluded.billing_frequency,
			billing_anchor_day=excluded.billing_anchor_day, allocation_method=excluded.allocation_method,
			labels_json=excluded.labels_json, cost_provenance=excluded.cost_provenance, updated_at=excluded.updated_at
	`), dto.ID, dto.Name, dto.ProviderID, dto.PlanName, dto.BillingMode, dto.Currency, dto.MonthlyFeeMicros, dto.OverageMicros, dto.BillingFrequency, dto.BillingAnchorDay, now, dto.AllocationMethod, string(labelsJSON), dto.CostProvenance, now)
	if err != nil {
		internalError(w, "upsert subscription", err)
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleDeleteSubscription(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`DELETE FROM subscriptions WHERE id = ?`), id)
	if err != nil {
		internalError(w, "delete subscription", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

func (s *Server) handleListPricing(w http.ResponseWriter, r *http.Request) {
	schedules := s.loadPricingSchedules(r.Context())
	out := make([]PricingScheduleDTO, 0, len(schedules))
	for _, sc := range schedules {
		out = append(out, PricingScheduleDTO{
			ID:                      sc.ID,
			ProviderID:              sc.ProviderID,
			ModelID:                 sc.ModelID,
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
			Notes:                   sc.Notes,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedules": out})
}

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
	if dto.ID == "" || dto.ProviderID == "" || dto.ModelID == "" || dto.InputMicrosPer1M < 0 || dto.OutputMicrosPer1M < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "id, provider_id, model_id, and non-negative rates are required"})
		return
	}
	if dto.ServiceTier == "" {
		dto.ServiceTier = "standard"
	}
	if dto.Currency == "" {
		dto.Currency = "USD"
	}
	if dto.PricingSource == "" {
		dto.PricingSource = "custom_override"
	}
	now := time.Now().UnixMilli()
	if dto.EffectiveFromMs == 0 {
		dto.EffectiveFromMs = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	}
	s.ensureProvider(r.Context(), s.store.SQL, dto.ProviderID, now)

	_, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`
		INSERT INTO pricing_schedules(id, provider_id, model_id, service_tier, context_tier_min_tokens, currency, input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m, cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m, effective_from, effective_to, pricing_source, notes)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			provider_id=excluded.provider_id, model_id=excluded.model_id, service_tier=excluded.service_tier,
			context_tier_min_tokens=excluded.context_tier_min_tokens, currency=excluded.currency,
			input_micros_per_1m=excluded.input_micros_per_1m, output_micros_per_1m=excluded.output_micros_per_1m,
			cache_read_micros_per_1m=excluded.cache_read_micros_per_1m, cache_write_5m_micros_per_1m=excluded.cache_write_5m_micros_per_1m,
			cache_write_1h_micros_per_1m=excluded.cache_write_1h_micros_per_1m, reasoning_micros_per_1m=excluded.reasoning_micros_per_1m,
			effective_from=excluded.effective_from, effective_to=excluded.effective_to, pricing_source=excluded.pricing_source, notes=excluded.notes
	`), dto.ID, dto.ProviderID, dto.ModelID, dto.ServiceTier, dto.ContextTierMinTokens, dto.Currency, dto.InputMicrosPer1M, dto.OutputMicrosPer1M, dto.CacheReadMicrosPer1M, dto.CacheWrite5mMicrosPer1M, dto.CacheWrite1hMicrosPer1M, dto.ReasoningMicrosPer1M, dto.EffectiveFromMs, dto.EffectiveToMs, dto.PricingSource, dto.Notes)
	if err != nil {
		internalError(w, "upsert pricing", err)
		return
	}
	_, _ = s.repriceEvents(r.Context(), dto.ProviderID, dto.ModelID)
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleDeletePricing(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_, err := s.store.SQL.ExecContext(r.Context(), s.store.Rebind(`DELETE FROM pricing_schedules WHERE id = ?`), id)
	if err != nil {
		internalError(w, "delete pricing", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

func (s *Server) handleReprice(w http.ResponseWriter, r *http.Request) {
	n, err := s.repriceEvents(r.Context(), "", "")
	if err != nil {
		internalError(w, "reprice events", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"repriced": n})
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
	randBuf := make([]byte, 4)
	_, _ = rand.Read(randBuf)
	name := fmt.Sprintf("analytics-backup-%s-%s.db", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(randBuf))
	savedName, err := s.store.BackupSQLite(r.Context(), s.cfg.BackupDir, name)
	if err != nil {
		log.Printf("analytics: backup failed: %v", err)
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "backup failed or already in progress"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "backup_file": savedName})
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

func (s *Server) loadSubscriptions(ctx context.Context) []SubscriptionDTO {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT id, name, provider_id, plan_name, billing_mode, currency, recurring_micros, overage_micros, billing_frequency, COALESCE(billing_anchor_day,1), cost_provenance, allocation_method, labels_json
		FROM subscriptions ORDER BY name ASC
	`)
	if err != nil {
		return []SubscriptionDTO{}
	}
	defer rows.Close()
	out := []SubscriptionDTO{}
	for rows.Next() {
		var dto SubscriptionDTO
		var labelsStr string
		if err := rows.Scan(&dto.ID, &dto.Name, &dto.ProviderID, &dto.PlanName, &dto.BillingMode, &dto.Currency, &dto.MonthlyFeeMicros, &dto.OverageMicros, &dto.BillingFrequency, &dto.BillingAnchorDay, &dto.CostProvenance, &dto.AllocationMethod, &labelsStr); err == nil {
			dto.Labels = map[string]string{}
			_ = json.Unmarshal([]byte(labelsStr), &dto.Labels)
			out = append(out, dto)
		}
	}
	return out
}

func (s *Server) loadDefaultSubByProvider(ctx context.Context) map[string]string {
	subs := s.loadSubscriptions(ctx)
	res := map[string]string{}
	for _, sub := range subs {
		if _, exists := res[sub.ProviderID]; !exists {
			res[sub.ProviderID] = sub.ID
		}
	}
	return res
}

func (s *Server) loadPricingSchedules(ctx context.Context) []engine.PricingSchedule {
	rows, err := s.store.SQL.QueryContext(ctx, `
		SELECT id, provider_id, model_id, service_tier, context_tier_min_tokens, currency,
		       input_micros_per_1m, output_micros_per_1m, cache_read_micros_per_1m,
		       cache_write_5m_micros_per_1m, cache_write_1h_micros_per_1m, reasoning_micros_per_1m,
		       effective_from, effective_to, pricing_source, notes
		FROM pricing_schedules ORDER BY effective_from DESC
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []engine.PricingSchedule
	for rows.Next() {
		var sc engine.PricingSchedule
		var reas, effTo sql.NullInt64
		if err := rows.Scan(&sc.ID, &sc.ProviderID, &sc.ModelID, &sc.ServiceTier, &sc.ContextTierMinTokens, &sc.Currency,
			&sc.InputMicrosPer1M, &sc.OutputMicrosPer1M, &sc.CacheReadMicrosPer1M,
			&sc.CacheWrite5mMicrosPer1M, &sc.CacheWrite1hMicrosPer1M, &reas,
			&sc.EffectiveFrom, &effTo, &sc.PricingSource, &sc.Notes); err == nil {
			if reas.Valid {
				v := reas.Int64
				sc.ReasoningMicrosPer1M = &v
			}
			if effTo.Valid {
				v := effTo.Int64
				sc.EffectiveTo = &v
			}
			out = append(out, sc)
		}
	}
	return out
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

// isBetterSchedule implements a strict transitive lexicographic priority order:
// 1. custom_override > official_vendor_list
// 2. exact service_tier > fallback "standard"
// 3. higher context_tier_min_tokens
// 4. newer effective_from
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

func percentile(vals []int64, p float64) int64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]int64(nil), vals...)
	sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
	idx := int(math.Ceil((p/100.0)*float64(len(cp)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return cp[idx]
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
