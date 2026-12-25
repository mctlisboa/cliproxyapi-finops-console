export type CurrencyCode = 'USD';

export type TokenAccountingSemantics =
  | 'independent'
  | 'separate_reasoning'
  | 'subset'
  | 'unknown';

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

export type TokenQuality = 'complete' | 'unclassified' | 'inconsistent' | 'missing';

export type PricingStatus =
  | 'priced'
  | 'unpriced_model'
  | 'missing_tokens'
  | 'failed_zero';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';

export type ServiceTier = 'standard' | 'priority' | 'flex' | 'batch';

export type FailureCategory =
  | 'rate_limit'
  | 'quota_exhausted'
  | 'upstream_5xx'
  | 'client_cancel'
  | 'auth_error';

export type CollectionSource = 'native_plugin' | 'queue_http' | 'queue_resp';

export interface Provider {
  id: string;
  displayName: string;
  tokenSemantics: TokenAccountingSemantics;
  billingModel: BillingMode;
  baseUrl: string;
  status: 'healthy' | 'degraded' | 'cooldown';
  routingStrategy: 'round-robin' | 'weighted-round-robin' | 'fill-first';
  activeAccounts: number;
  totalAccounts: number;
}

export interface UpstreamAccount {
  id: string;
  providerId: string;
  subscriptionId: string;
  authId: string;
  authIndex: string;
  label: string;
  accountHash: string;
  authType: 'oauth' | 'apikey' | 'vertex';
  status: 'active' | 'cooldown' | 'disabled' | 'rotated';
  priority: number;
  weight: number;
  cooldownUntilMs: number | null;
  lastVerifiedAtMs: number;
  lastRefreshAtMs: number;
  emailHint?: string;
}

export interface QuotaWindow {
  id: string;
  windowKind: '5h_rolling' | 'daily' | 'weekly' | 'monthly' | 'model_bucket';
  label: string;
  modelScope: string;
  provenance: QuotaProvenance;
  utilizationPct: number | null;
  remainingUnits: number | null;
  limitUnits: number | null;
  unitLabel: string;
  resetsAtMs: number | null;
  projectedExhaustionMs: number | null;
  rateLimited: boolean;
  lastRefreshedAtMs: number;
}

export interface Subscription {
  id: string;
  name: string;
  providerId: string;
  planName: string;
  billingMode: BillingMode;
  currency: CurrencyCode;
  /** Exact monthly fixed fee in micro-USD (1 USD = 1_000_000 micros). 0 for pure PAYG. */
  monthlyFeeMicros: number;
  /** Optional confirmed overage charges in current cycle (micro-USD). */
  overageMicros: number;
  billingFrequency: 'monthly' | 'annual' | 'metered';
  billingAnchorDay: number;
  activatedAtMs: number;
  renewsAtMs: number | null;
  cancelledAtMs: number | null;
  costProvenance: CostProvenance;
  allocationMethod: AllocationMethod;
  labels: Record<string, string>;
  quotaWindows: QuotaWindow[];
}

export interface Harness {
  id: string;
  displayName: string;
  category: 'coding_cli' | 'ide' | 'background_agent' | 'unattributed';
  description: string;
  clientKeyCount: number;
  defaultProjectId: string;
}

export interface Project {
  id: string;
  displayName: string;
  team: string;
  costCentre: string;
  environment: 'development' | 'staging' | 'production' | 'ci';
  monthlyBudgetMicros: number;
}

export interface Agent {
  id: string;
  displayName: string;
  projectId: string;
  harnessId: string;
  agentKind: 'interactive' | 'background_worker' | 'ci_reviewer' | 'automation';
}

export interface ClientIdentity {
  id: string;
  identityGroupId: string;
  clientKeyHash: string;
  keyLabel: string;
  harnessId: string;
  projectId: string;
  agentId: string;
  team: string;
  environment: 'development' | 'staging' | 'production' | 'ci';
  costCentre: string;
  status: 'active' | 'rotated' | 'revoked';
  createdAtMs: number;
  lastUsedAtMs: number;
}

export interface ModelSpec {
  id: string;
  providerId: string;
  displayName: string;
  family: string;
  contextWindow: number;
  supportsReasoning: boolean;
  supportsCaching: boolean;
  aliases: string[];
}

export interface PricingSchedule {
  id: string;
  providerId: string;
  modelId: string;
  serviceTier: ServiceTier;
  contextTierMinTokens: number;
  currency: CurrencyCode;
  /** All rates are exact integer micro-USD per 1,000,000 tokens. */
  inputMicrosPer1M: number;
  outputMicrosPer1M: number;
  cacheReadMicrosPer1M: number;
  cacheWrite5mMicrosPer1M: number;
  cacheWrite1hMicrosPer1M: number;
  reasoningMicrosPer1M: number | null;
  effectiveFromMs: number;
  effectiveToMs: number | null;
  pricingSource: 'official_vendor_list' | 'custom_override';
  notes: string;
}

export interface UsageEvent {
  requestId: string;
  traceId: string;
  requestedAtMs: number;
  dayKey: string; // YYYY-MM-DD UTC
  collectionSource: CollectionSource;

  providerId: string;
  executorType: string;
  upstreamAccountId: string;
  subscriptionId: string;
  requestedAlias: string;
  executedModel: string;
  responseModel: string;
  isSubstituted: boolean;
  reasoningEffort: ReasoningEffort;
  serviceTier: ServiceTier;
  stream: boolean;

  clientKeyHash: string;
  clientIdentityId: string | null;
  harnessId: string;
  projectId: string;
  agentId: string;
  attributionStatus: AttributionStatus;

  latencyMs: number;
  ttftMs: number | null;
  failed: boolean;
  httpStatus: number;
  failureCategory: FailureCategory | null;

  tokenQuality: TokenQuality;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  totalTokens: number;

  pricingScheduleId: string | null;
  pricingStatus: PricingStatus;
  /** NULL when unpriced_model or missing_tokens — never coerced to 0. */
  apiEquivMicros: number | null;
  /** Non-zero only for PAYG metered providers. */
  meteredActualMicros: number;
  safeHeaders: Record<string, string>;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  author: string;
  abiVersion: number;
  schemaVersion: number;
  enabled: boolean;
  installed: boolean;
  fused: boolean;
  capabilities: string[];
  description: string;
  config: Record<string, string | number | boolean>;
  health?: {
    status: 'healthy' | 'degraded' | 'spooling';
    bufferDepth: number;
    bufferCapacity: number;
    spoolBytes: number;
    spoolCapBytes: number;
    eventsAccepted: number;
    eventsDropped: number;
    avgCallbackUs: number;
    lastFlushMs: number;
  };
}

export interface CollectionHealth {
  proxyInstanceId: string;
  proxyVersion: string;
  managementApiVersion: 'v8' | 'v0';
  collectionMode: CollectionSource;
  losslessGuarantee: boolean;
  status: 'healthy' | 'degraded' | 'spooling';
  lastHeartbeatMs: number;
  eventsAccepted24h: number;
  eventsDropped24h: number;
  bufferDepth: number;
  bufferCapacity: number;
  spoolBytes: number;
  spoolCapBytes: number;
  avgPluginCallbackUs: number;
  analyticsDbSizeMb: number;
  retentionDaysRaw: number;
  missingTokenEventsInWindow: number;
  unpricedEventsInWindow: number;
}

export interface AlertItem {
  id: string;
  severity: 'critical' | 'warning' | 'info';
  kind: 'quota_exhaustion' | 'budget_threshold' | 'underutilization' | 'error_rate' | 'collection_health';
  title: string;
  detail: string;
  scopeType: 'subscription' | 'harness' | 'project' | 'provider' | 'system';
  scopeId: string;
  triggeredAtMs: number;
  acknowledged: boolean;
}

export type DateRangePreset = '7d' | '14d' | '30d' | '60d' | '90d' | 'custom';

export interface FilterState {
  preset: DateRangePreset;
  startMs: number;
  endMs: number;
  comparePrevious: boolean;
  providerId: string | 'all';
  subscriptionId: string | 'all';
  harnessId: string | 'all';
  projectId: string | 'all';
  modelId: string | 'all';
  allocationMethodOverride: AllocationMethod | 'subscription_default';
}

export interface AllocationSlice {
  key: string;
  label: string;
  allocatedMicros: number;
  apiEquivMicros: number;
  tokens: number;
  requests: number;
  sharePct: number;
  isUnallocated?: boolean;
}

export interface SubscriptionRollup {
  subscription: Subscription;
  providerName: string;
  accounts: UpstreamAccount[];
  requests: number;
  successRequests: number;
  failedRequests: number;
  rateLimitRequests: number;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  actualExpenditureMicros: number;
  confirmedExpenditureMicros: number;
  configuredExpenditureMicros: number;
  apiEquivMicros: number;
  savingsMicros: number;
  breakEvenRatio: number | null;
  breakEvenDayOfPeriod: number | null;
  pricingCoveragePct: number;
  effectiveCostPer1MTokensMicros: number | null;
  costPerRequestMicros: number | null;
  underutilized: boolean;
  highestQuotaPct: number | null;
  highestQuotaProvenance: QuotaProvenance;
  allocationMethodUsed: AllocationMethod;
  harnessAllocations: AllocationSlice[];
  projectAllocations: AllocationSlice[];
  unallocatedMicros: number;
}

export interface HarnessRollup {
  harness: Harness;
  requests: number;
  successRequests: number;
  failedRequests: number;
  rateLimitRequests: number;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  allocatedActualMicros: number;
  apiEquivMicros: number;
  estimatedSavingsMicros: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTtftMs: number | null;
  cacheEfficiencyPct: number;
  costPerRequestMicros: number | null;
  effectiveCostPer1MTokensMicros: number | null;
  topModels: Array<{ modelId: string; tokens: number; requests: number; apiEquivMicros: number }>;
  topProviders: Array<{ providerId: string; tokens: number; requests: number }>;
  subscriptionBreakdown: Array<{ subscriptionId: string; subscriptionName: string; allocatedMicros: number; apiEquivMicros: number; tokens: number }>;
  attributionStatus: AttributionStatus;
}

export interface ProjectRollup {
  project: Project;
  requests: number;
  totalTokens: number;
  allocatedActualMicros: number;
  apiEquivMicros: number;
  budgetUtilizationPct: number;
  topHarnesses: Array<{ harnessId: string; allocatedMicros: number }>;
}

export interface AgentRollup {
  agent: Agent;
  projectName: string;
  harnessName: string;
  requests: number;
  failedRequests: number;
  totalTokens: number;
  allocatedActualMicros: number;
  apiEquivMicros: number;
  avgLatencyMs: number;
}

export interface ModelRollup {
  modelId: string;
  displayName: string;
  providerId: string;
  providerName: string;
  family: string;
  requestedAsPrimary: number;
  executedCount: number;
  substitutedCount: number;
  failedCount: number;
  failureRatePct: number;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  cacheEfficiencyPct: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  apiEquivMicros: number;
  effectiveApiCostPer1MTokensMicros: number | null;
  isPriced: boolean;
  reasoningEffortCounts: Record<ReasoningEffort, number>;
}

export interface DailySeriesPoint {
  dayKey: string;
  timestampMs: number;
  requests: number;
  successRequests: number;
  failedRequests: number;
  rateLimitRequests: number;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  actualExpenditureMicros: number;
  apiEquivMicros: number;
  savingsMicros: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTtftMs: number | null;
}

export interface ReconciliationReport {
  totalSubscriptionAndPaygActualMicros: number;
  sumAllocatedAcrossHarnessesMicros: number;
  unallocatedIdleMicros: number;
  residualMicros: number; // Always 0 by Largest Remainder guarantee
  reconciled: boolean;
  pricingCoveragePct: number;
  attributionCoveragePct: number;
  unpricedRequestCount: number;
  missingTokenRequestCount: number;
}

export interface OverviewSummary {
  windowDays: number;
  activeProviders: number;
  activeSubscriptions: number;
  availableAccounts: number;
  totalAccounts: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  rateLimitRequests: number;
  errorRatePct: number;
  totalTokens: number;
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputNonReasonTokens: number;
  reasoningTokens: number;
  cacheEfficiencyPct: number;
  actualExpenditureMicros: number;
  confirmedExpenditureMicros: number;
  configuredExpenditureMicros: number;
  apiEquivMicros: number;
  estimatedSavingsMicros: number;
  monthlyForecastMicros: number;
  effectiveCostPer1MTokensMicros: number | null;
  costPerRequestMicros: number | null;
  costPerSuccessRequestMicros: number | null;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTtftMs: number | null;
  pricingCoveragePct: number;
  attributionCoveragePct: number;
  avgSubscriptionUtilizationPct: number;
  underutilizedSubscriptionCount: number;
  approachingExhaustionCount: number;
}

export interface ComparisonDeltas {
  requestsPct: number | null;
  tokensPct: number | null;
  actualExpenditurePct: number | null;
  apiEquivPct: number | null;
  savingsPct: number | null;
  errorRateDiffPts: number;
  avgLatencyPct: number | null;
}

export interface AnalyticsSnapshot {
  filter: FilterState;
  overview: OverviewSummary;
  comparison: ComparisonDeltas | null;
  subscriptions: SubscriptionRollup[];
  harnesses: HarnessRollup[];
  projects: ProjectRollup[];
  agents: AgentRollup[];
  models: ModelRollup[];
  dailySeries: DailySeriesPoint[];
  reconciliation: ReconciliationReport;
  alerts: AlertItem[];
  filteredEvents: UsageEvent[];
}
