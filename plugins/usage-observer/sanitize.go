package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"time"
)

// UpstreamUsageRecord mirrors CLIProxyAPI's public sdk/pluginapi.UsageRecord JSON contract
// without importing any upstream Go package (zero-fork standalone C-ABI plugin).
type UpstreamUsageRecord struct {
	RequestID           string              `json:"RequestID"`
	TraceID             string              `json:"TraceID"`
	SelectionID         string              `json:"SelectionID"`
	Provider            string              `json:"Provider"`
	BaseURL             string              `json:"BaseURL"`
	ExecutorType        string              `json:"ExecutorType"`
	Model               string              `json:"Model"`
	Alias               string              `json:"Alias"`
	APIKey              string              `json:"APIKey"`
	IsNativeKey         bool                `json:"IsNativeKey"`
	AccessProvider      string              `json:"AccessProvider"`
	SessionID           string              `json:"SessionID"`
	ParentSessionID     string              `json:"ParentSessionID"`
	AuthID              string              `json:"AuthID"`
	AuthIndex           string              `json:"AuthIndex"`
	AccountID           string              `json:"AccountID"`
	AuthType            string              `json:"AuthType"`
	Source              string              `json:"Source"`
	ReasoningEffort     string              `json:"ReasoningEffort"`
	ServiceTier         string              `json:"ServiceTier"`
	EffectiveServiceTier string             `json:"EffectiveServiceTier"`
	ResponseServiceTier string              `json:"ResponseServiceTier"`
	ResponseModel       string              `json:"ResponseModel"`
	Generate            bool                `json:"Generate"`
	Stream              bool                `json:"Stream"`
	RequestedAt         time.Time           `json:"RequestedAt"`
	Latency             time.Duration       `json:"Latency"`
	TTFT                time.Duration       `json:"TTFT"`
	Failed              bool                `json:"Failed"`
	Failure             UpstreamUsageFailure `json:"Failure"`
	Detail              UpstreamUsageDetail `json:"Detail"`
	ResponseHeaders     http.Header         `json:"ResponseHeaders"`
}

type UpstreamUsageFailure struct {
	StatusCode int    `json:"StatusCode"`
	Body       string `json:"Body"`
}

type UpstreamUsageDetail struct {
	InputTokens           int64  `json:"InputTokens"`
	OutputTokens          int64  `json:"OutputTokens"`
	ReasoningTokens       int64  `json:"ReasoningTokens"`
	CachedTokens          int64  `json:"CachedTokens"`
	CacheReadTokens       int64  `json:"CacheReadTokens"`
	CacheCreationTokens   int64  `json:"CacheCreationTokens"`
	TotalTokens           int64  `json:"TotalTokens"`
	CacheCreation5mTokens *int64 `json:"CacheCreation5mTokens"`
	CacheCreation1hTokens *int64 `json:"CacheCreation1hTokens"`
}

// NormalizedEvent is the zero-secret payload forwarded to the Analytics Service.
type NormalizedEvent struct {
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
	HTTPStatus            int               `json:"http_status"`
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

func hmacHash(salt, val string) string {
	v := strings.TrimSpace(val)
	if v == "" || salt == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(salt))
	mac.Write([]byte(v))
	return hex.EncodeToString(mac.Sum(nil))
}

func sanitizeResponseHeaders(hdrs http.Header) map[string]string {
	if len(hdrs) == 0 {
		return nil
	}
	out := make(map[string]string)
	for k, vals := range hdrs {
		if len(vals) == 0 {
			continue
		}
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "retry-after" ||
			lk == "x-request-id" ||
			lk == "request-id" ||
			lk == "openai-processing-ms" ||
			strings.HasPrefix(lk, "x-ratelimit-") ||
			strings.HasPrefix(lk, "anthropic-ratelimit-") {
			v := strings.TrimSpace(vals[0])
			if len(v) > 128 {
				v = v[:128]
			}
			out[lk] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func classifyFailure(failed bool, statusCode int, body string) string {
	if !failed {
		return ""
	}
	if len(body) > 4096 {
		body = body[:4096]
	}
	lower := strings.ToLower(body)
	switch {
	case statusCode == 429 && (strings.Contains(lower, "quota") || strings.Contains(lower, "exhaust")):
		return "quota_exhausted"
	case statusCode == 429:
		return "rate_limit"
	case statusCode == 401 || statusCode == 403:
		return "auth_error"
	case statusCode == 499 || strings.Contains(lower, "cancel"):
		return "client_cancel"
	case statusCode >= 500:
		return "upstream_5xx"
	default:
		return "upstream_error"
	}
}

func normalizeRecord(proxyInstanceID, hmacSalt string, rec UpstreamUsageRecord) NormalizedEvent {
	reqAtMs := rec.RequestedAt.UnixMilli()
	if rec.RequestedAt.IsZero() {
		reqAtMs = time.Now().UnixMilli()
	}
	tier := rec.ResponseServiceTier
	if tier == "" {
		tier = rec.EffectiveServiceTier
	}
	if tier == "" {
		tier = rec.ServiceTier
	}
	if tier == "" {
		tier = "standard"
	}
	httpStatus := 200
	if rec.Failed {
		httpStatus = rec.Failure.StatusCode
		if httpStatus == 0 {
			httpStatus = 500
		}
	}
	var ttftPtr *int64
	if rec.TTFT > 0 {
		ms := rec.TTFT.Milliseconds()
		ttftPtr = &ms
	}

	// NOTE: rec.APIKey, rec.SessionID, and rec.Failure.Body are NEVER forwarded verbatim!
	return NormalizedEvent{
		ProxyInstanceID:       proxyInstanceID,
		RequestID:             rec.RequestID,
		TraceID:               rec.TraceID,
		SelectionID:           rec.SelectionID,
		SessionIDHash:         hmacHash(hmacSalt, rec.SessionID),
		RequestedAtMs:         reqAtMs,
		CollectionSource:      "native_plugin",
		ProviderID:            strings.ToLower(strings.TrimSpace(rec.Provider)),
		ExecutorType:          rec.ExecutorType,
		AuthID:                rec.AuthID,
		AuthIndex:             rec.AuthIndex,
		AccountID:             rec.AccountID,
		AuthType:              rec.AuthType,
		RequestedAlias:        rec.Alias,
		ExecutedModel:         rec.Model,
		ResponseModel:         rec.ResponseModel,
		ReasoningEffort:       rec.ReasoningEffort,
		ServiceTier:           tier,
		Stream:                rec.Stream,
		ClientKeyHash:         hmacHash(hmacSalt, rec.APIKey),
		LatencyMs:             rec.Latency.Milliseconds(),
		TTFTMs:                ttftPtr,
		Failed:                rec.Failed,
		HTTPStatus:            httpStatus,
		FailureCategory:       classifyFailure(rec.Failed, httpStatus, rec.Failure.Body),
		InputTokens:           rec.Detail.InputTokens,
		OutputTokens:          rec.Detail.OutputTokens,
		ReasoningTokens:       rec.Detail.ReasoningTokens,
		CachedTokens:          rec.Detail.CachedTokens,
		CacheReadTokens:       rec.Detail.CacheReadTokens,
		CacheCreationTokens:   rec.Detail.CacheCreationTokens,
		CacheCreation5mTokens: rec.Detail.CacheCreation5mTokens,
		CacheCreation1hTokens: rec.Detail.CacheCreation1hTokens,
		TotalTokens:           rec.Detail.TotalTokens,
		SafeHeaders:           sanitizeResponseHeaders(rec.ResponseHeaders),
	}
}
