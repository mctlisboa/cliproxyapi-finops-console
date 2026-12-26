export type ApiVersion = 'v8' | 'v0' | 'unavailable';

export type TokenAccountingSemantics =
  | 'independent'
  | 'separate_reasoning'
  | 'subset'
  | 'unknown';

export type TokenQuality = 'complete' | 'unclassified' | 'inconsistent' | 'missing';

export type PricingStatus =
  | 'priced'
  | 'unpriced_model'
  | 'missing_tokens'
  | 'failed_zero';

export type BillingMode = 'fixed_recurring' | 'payg_metered' | 'hybrid';

export type CostProvenance =
  | 'confirmed_invoice'
  | 'configured_recurring'
  | 'metered_estimated';

export type AllocationMethod = 'api_equivalent' | 'tokens' | 'requests' | 'manual';

export type AttributionStatus = 'explicit' | 'reliably_detected' | 'unattributed';

export type QuotaProvenance =
  | 'provider_reported'
  | 'local_count'
  | 'estimated'
  | 'unknown';

export type CollectionSource = 'native_plugin' | 'queue_http' | 'queue_resp';

export type ServiceTier = 'standard' | 'priority' | 'flex' | 'batch';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';

export interface CanonicalTokenBreakdown {
  schemaVersion: 2;
  quality: TokenQuality;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  unclassifiedTokens: number;
}

export interface IngestUsageEvent {
  proxy_instance_id: string;
  request_id: string;
  trace_id?: string;
  selection_id?: string;
  session_id_hash?: string;
  requested_at_ms: number;
  collection_source: CollectionSource;
  provider_id: string;
  executor_type?: string;
  auth_id?: string;
  auth_index?: string;
  account_id?: string;
  auth_type?: string;
  requested_alias?: string;
  executed_model: string;
  response_model?: string;
  reasoning_effort?: string;
  service_tier?: string;
  stream: boolean;
  client_key_hash?: string;
  latency_ms: number;
  ttft_ms?: number | null;
  failed: boolean;
  http_status?: number;
  failure_category?: string;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cache_creation_5m_tokens?: number | null;
  cache_creation_1h_tokens?: number | null;
  total_tokens: number;
  safe_headers?: Record<string, string>;
}

export interface IngestUsageBatchRequest {
  collector_version: string;
  proxy_instance_id: string;
  collection_source: CollectionSource;
  events: IngestUsageEvent[];
}

export interface IngestUsageBatchResponse {
  accepted: number;
  deduplicated: number;
  rejected: number;
}

export type FinancialReportingStatus =
  | 'complete'
  | 'incomplete'
  | 'degraded'
  | 'stale'
  | 'unknown'
  | 'migrating';

export interface RollupBackfillStatus {
  status: 'pending' | 'in_progress' | 'complete' | 'failed';
  last_event_id: number;
  total_raw_events: number;
  processed_events: number;
  min_raw_bucket_ms?: number | null;
  started_at_ms?: number | null;
  completed_at_ms?: number | null;
  last_error?: string;
}

export interface CollectorHeartbeatRequest {
  proxy_instance_id: string;
  collector_kind: CollectionSource;
  collector_version: string;
  status: 'healthy' | 'degraded' | 'spooling' | 'error';
  buffer_depth: number;
  spool_bytes: number;
  events_received?: number;
  events_accepted: number;
  events_persisted?: number;
  events_rejected?: number;
  events_pending?: number;
  events_dropped: number;
  avg_callback_us?: number;
  last_error?: string;
  completeness_pct?: number;
  financial_reporting_status?: FinancialReportingStatus;
}

export interface AnalyticsHealthResponse {
  status: 'ok' | 'degraded';
  version: string;
  db_driver: 'sqlite' | 'postgres';
  db_size_bytes: number;
  total_events: number;
  last_ingested_at_ms: number | null;
  collection_completeness_pct: number | null;
  financial_reporting_status: FinancialReportingStatus;
  rollup_backfill?: RollupBackfillStatus;
  collectors: Array<{
    proxy_instance_id: string;
    collector_kind: CollectionSource;
    status: string;
    reported_at_ms: number;
    buffer_depth: number;
    spool_bytes: number;
    events_received?: number;
    events_accepted: number;
    events_persisted?: number;
    events_rejected?: number;
    events_pending?: number;
    events_dropped: number;
    completeness_pct: number | null;
    financial_reporting_status: FinancialReportingStatus;
    last_error?: string;
  }>;
}

export interface AccountLinkPreviewResponse {
  upstream_account_id: string;
  subscription_id: string;
  effective_from_ms: number;
  affected_requests: number;
  affected_tokens: number;
  affected_api_equiv_micros: number;
  earliest_event_ms: number | null;
  latest_event_ms: number | null;
  overlap_conflict: string;
}

export interface UpstreamAccountDTO {
  id: string;
  proxy_instance_id: string;
  provider_id: string;
  auth_id: string;
  auth_index: string;
  account_label: string;
  auth_type: string;
  status: 'active' | 'retired' | 'disabled';
  first_seen_at_ms: number;
  retired_at_ms?: number | null;
  active_subscription_id: string;
}

export interface BillingPeriodDTO {
  id: string;
  subscription_id: string;
  period_start_ms: number;
  period_end_ms: number;
  status: 'open' | 'closed';
  currency: string;
  base_fee_micros: number;
  overage_micros: number;
  confirmed_total_micros: number | null;
  confirmed_charges_sum_micros?: number;
}

export interface SubscriptionChargeDTO {
  id?: string;
  billing_period_id: string;
  charge_type:
    | 'base_fee'
    | 'overage'
    | 'credit'
    | 'tax'
    | 'payg_invoice'
    | 'reversal'
    | 'reconciliation_adjustment';
  provenance: 'confirmed' | 'configured_estimate';
  currency: string;
  amount_micros: number;
  charged_at_ms?: number;
  notes: string;
}

export interface QuotaSnapshotDTO {
  id?: number;
  upstream_account_id: string;
  subscription_id?: string;
  observed_at_ms: number;
  window_kind: string;
  model_scope: string;
  provenance: QuotaProvenance;
  utilization_pct: number | null;
  remaining_units: number | null;
  limit_units: number | null;
  unit_label: string;
  resets_at_ms: number | null;
  rate_limited: boolean;
}

export interface SubscriptionDTO {
  id: string;
  name: string;
  provider_id: string;
  plan_name: string;
  billing_mode: BillingMode;
  currency: string;
  monthly_fee_micros: number;
  overage_micros: number;
  billing_frequency: string;
  billing_anchor_day: number;
  activated_at_ms?: number;
  cancelled_at_ms?: number | null;
  cost_provenance: CostProvenance;
  allocation_method: AllocationMethod;
  labels: Record<string, string>;
}

export interface PricingScheduleDTO {
  id: string;
  provider_id: string;
  model_id: string;
  service_tier: ServiceTier;
  context_tier_min_tokens: number;
  currency: string;
  input_micros_per_1m: number;
  output_micros_per_1m: number;
  cache_read_micros_per_1m: number;
  cache_write_5m_micros_per_1m: number;
  cache_write_1h_micros_per_1m: number;
  reasoning_micros_per_1m: number | null;
  effective_from_ms: number;
  effective_to_ms: number | null;
  pricing_source: 'official_vendor_list' | 'custom_override';
  notes: string;
}

export interface ClientIdentityDTO {
  id: string;
  identity_group_id: string;
  client_key_hash: string;
  key_label: string;
  harness_id: string;
  project_id: string;
  agent_id: string;
  team: string;
  environment: string;
  cost_centre: string;
  status: 'active' | 'rotated' | 'revoked';
}

export interface ManagementCapabilities {
  apiVersion: ApiVersion;
  baseUrl: string;
  serverVersion: string | null;
  buildDate: string | null;
  supportsPlugin: boolean;
  homeModeDetected: boolean;
  v0DeprecationWarning: boolean;
}
