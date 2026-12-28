import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AnalyticsClient,
  ManagementApiAdapter,
} from '@cliproxy-finops/api-client';
import type {
  AnalyticsHealthResponse,
  ClientIdentityDTO,
  CurrencyReconciliationEntry,
  FinancialReportingStatus,
  ManagementCapabilities,
  PricingScheduleDTO,
  PricingSyncStatusResponse,
  QuotaSnapshotDTO,
  RollupBackfillStatus,
  SubscriptionDTO,
  UnpricedObservedModelDTO,
  UpstreamAccountDTO,
} from '@cliproxy-finops/analytics-contracts';
import {
  ANCHOR_NOW_MS,
  BASE_COLLECTION_HEALTH,
  CLIENT_IDENTITIES,
  DAY_MS,
  HARNESSES,
  INITIAL_PLUGINS,
  PRICING_SCHEDULES,
  PROVIDERS,
  SUBSCRIPTIONS,
  UPSTREAM_ACCOUNTS,
  computeAnalyticsSnapshot,
  createDefaultFilter,
  getSyntheticEvents,
  presetToDays,
  type AllocationMethod,
  type AnalyticsSnapshot,
  type DateRangePreset,
  type PricingSchedule,
  type Subscription,
} from '@cliproxy-finops/synthetic-data';

import {
  discoverInitialConnection,
  isAbortOrTimeoutError,
  probeAnalyticsService,
  probeProxyService,
  sanitizeHttpUrl,
  validateServerUrl,
  type AccessMode,
  type AnalyticsProbeResult,
  type DiscoverySource,
  type ProxyProbeResult,
  type StoredConnectionConfig,
} from './connectionDiscovery';

import {
  parseHashRoute,
  routeToHash,
  type ParsedHashRoute,
  type PluginViewTab,
} from '../utils/hashRouting';

export type { AccessMode, DiscoverySource, PluginViewTab };
export type ConsoleRoute =
  | 'overview'
  | 'live'
  | 'quota'
  | 'subscriptions'
  | 'subscription-detail'
  | 'harnesses'
  | 'harness-detail'
  | 'financial'
  | 'tokens'
  | 'models'
  | 'requests'
  | 'routing'
  | 'providers'
  | 'quick-start'
  | 'credentials'
  | 'oauth'
  | 'oauth-excluded'
  | 'oauth-model-alias'
  | 'api-keys'
  | 'plugins'
  | 'pricing'
  | 'config'
  | 'logs'
  | 'system'
  | 'settings';

const ANALYTICS_ONLY_ROUTES: ReadonlySet<ConsoleRoute> = new Set([
  'live',
  'subscriptions',
  'subscription-detail',
  'harnesses',
  'harness-detail',
  'financial',
  'tokens',
  'models',
  'requests',
  'pricing',
]);

const MANAGEMENT_ONLY_ROUTES: ReadonlySet<ConsoleRoute> = new Set([
  'routing',
  'providers',
  'quick-start',
  'oauth',
  'oauth-excluded',
  'oauth-model-alias',
  'api-keys',
  'plugins',
  'config',
  'logs',
  'system',
]);

export function isRouteAllowedForAccessMode(route: ConsoleRoute, accessMode: AccessMode): boolean {
  if (accessMode === 'full' || accessMode === 'demo') return true;
  if (accessMode === 'management_only') {
    return !ANALYTICS_ONLY_ROUTES.has(route);
  }
  if (accessMode === 'analytics_only') {
    return !MANAGEMENT_ONLY_ROUTES.has(route);
  }
  return true;
}

export function defaultRouteForAccessMode(_accessMode: AccessMode): ConsoleRoute {
  return 'overview';
}

export type OverviewLens = 'operations' | 'finops';
export type DataMode = 'live' | 'synthetic';
export type ThemeMode = 'dark' | 'light';

export type ConnectionConfig = StoredConnectionConfig;

export interface LiveSummaryPayload {
  window?: {
    start_ms: number;
    end_ms: number;
    allocation_method: string;
    allocation_status?: 'finalised' | 'provisional';
    consumer_filtered: boolean;
    truncated: boolean;
  };
  overview: {
    currency?: string;
    total_requests: number;
    successful_requests: number;
    failed_requests: number;
    rate_limited_requests: number;
    priced_requests?: number;
    unpriced_requests?: number;
    partial_unsupported_requests?: number;
    fallback_estimate_requests?: number;
    stale_quote_requests?: number;
    legacy_baseline_requests?: number;
    override_requests?: number;
    total_tokens: number;
    priced_tokens?: number;
    unpriced_tokens?: number;
    input_uncached_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    output_non_reason_tokens: number;
    reasoning_tokens: number;
    confirmed_spend_micros?: number | null;
    configured_recurring_micros?: number | null;
    estimated_payg_micros?: number | null;
    metered_payg_micros?: number | null;
    actual_spend_micros: number | null;
    api_equiv_micros: number | null;
    net_savings_micros: number | null;
    p50_latency_ms: number;
    p95_latency_ms: number;
    pricing_coverage_pct: number;
    pricing_token_coverage_pct?: number;
    attribution_coverage_pct: number;
    collection_completeness_pct?: number | null;
    collection_history_complete?: boolean;
    collection_history_status?: FinancialReportingStatus;
    historical_dropped_events?: number;
    latest_collector_status?: FinancialReportingStatus;
    financial_reporting_status?: FinancialReportingStatus;
    mixed_currencies?: boolean;
  };
  rollup_backfill?: RollupBackfillStatus;
  currency_totals?: Record<
    string,
    {
      actual_spend_micros?: number;
      confirmed_spend_micros?: number;
      configured_recurring_micros?: number;
      estimated_payg_micros?: number;
      api_equiv_micros?: number;
      net_savings_micros?: number;
      residual_micros?: number;
      scoped_residual_micros?: number;
    }
  >;
  currency_summaries?: Record<
    string,
    {
      currency: string;
      actual_spend_micros: number;
      confirmed_spend_micros: number;
      configured_recurring_micros: number;
      estimated_payg_micros: number;
      api_equiv_micros: number;
      net_savings_micros: number | null;
      comparable: boolean;
    }
  >;
  reconciliation: {
    actual_spend_micros: number | null;
    allocated_micros: number | null;
    unallocated_micros: number | null;
    filtered_allocated_micros?: number | null;
    residual_micros: number | null;
    scoped_actual_spend_micros?: number | null;
    scoped_allocated_micros?: number | null;
    scoped_unallocated_micros?: number | null;
    scoped_residual_micros?: number | null;
    by_currency?: Record<string, CurrencyReconciliationEntry>;
    reconciled: boolean;
  };
  daily_series: Array<{
    date: string;
    requests: number;
    failed: number;
    rate_limited: number;
    input_uncached_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    output_non_reason_tokens?: number;
    reasoning_tokens: number;
    cached_tokens: number;
    total_tokens: number;
    api_equiv_micros: number;
    actual_spend_micros?: number | null;
    actual_spend_by_currency?: Record<string, number>;
    accrued_spend_by_currency?: Record<string, number>;
    metered_spend_by_currency?: Record<string, number>;
    posted_invoice_by_currency?: Record<string, number>;
  }>;
  providers?: Array<{
    provider_id: string;
    requests: number;
    failed: number;
    total_tokens: number;
    api_equiv_micros: number;
    p50_latency_ms: number;
    p95_latency_ms: number;
  }>;
  subscriptions: Array<{
    id: string;
    name: string;
    provider_id: string;
    plan_name: string;
    billing_mode: string;
    currency?: string;
    api_equiv_currency?: string;
    currency_mismatch?: boolean;
    cost_provenance: string;
    allocation_method_used?: string;
    allocation_status?: 'finalised' | 'provisional';
    confirmed_spend_micros?: number;
    configured_recurring_micros?: number;
    metered_payg_micros?: number;
    prorated_fee_micros: number;
    unallocated_micros?: number;
    api_equiv_micros: number;
    net_savings_micros: number | null;
    break_even_ratio: number | null;
    requests: number;
    failed: number;
    total_tokens: number;
    unpriced_requests: number;
    subscription_actual_spend_micros?: number;
    subscription_unallocated_micros?: number;
    subscription_api_equiv_micros?: number;
    subscription_total_requests?: number;
    subscription_total_tokens?: number;
    underutilized: boolean;
    harness_allocations?: Array<{
      harness_id: string;
      allocated_micros: number;
      api_equiv_micros: number;
      tokens?: number;
      requests?: number;
      share_pct: number;
      models?: Array<{
        model_id: string;
        requests: number;
        tokens: number;
        api_equiv_micros: number;
      }>;
    }>;
    quota_snapshots?: QuotaSnapshotDTO[];
  }>;
  harnesses: Array<{
    harness_id: string;
    currency?: string;
    mixed_currencies?: boolean;
    requests: number;
    failed: number;
    total_tokens: number;
    cache_hit_pct?: number;
    api_equiv_micros: number | null;
    allocated_micros: number | null;
    net_savings_micros: number | null;
    share_basis_points: number | null;
    currency_totals?: Record<
      string,
      {
        allocated_micros?: number;
        api_equiv_micros?: number;
        net_savings_micros?: number;
      }
    >;
  }>;
  projects?: Array<{
    project_id: string;
    currency?: string;
    mixed_currencies?: boolean;
    requests: number;
    total_tokens: number;
    api_equiv_micros: number | null;
    allocated_micros: number | null;
    currency_totals?: Record<
      string,
      {
        allocated_micros?: number;
        api_equiv_micros?: number;
        net_savings_micros?: number;
      }
    >;
  }>;
  models: Array<{
    provider_id: string;
    model_id: string;
    requests: number;
    failed: number;
    total_tokens: number;
    cache_read_tokens: number;
    input_total_tokens: number;
    reasoning_tokens: number;
    api_equiv_micros: number;
    unpriced_requests: number;
    p50_latency_ms: number;
    p95_latency_ms: number;
    cache_hit_pct: number;
  }>;
}

export interface PendingAnalyticsDiscovery {
  promise: Promise<AnalyticsProbeResult>;
  controller: AbortController;
}

export interface ConnectionUpdateResult {
  ok: boolean;
  cancelled?: boolean;
  accessMode: AccessMode;
  message: string;
  proxyProbe: ProxyProbeResult;
  analyticsProbe: AnalyticsProbeResult;
  technicalDetail?: string;
}

export interface ConsoleContextValue {
  route: ConsoleRoute;
  setRoute: (r: ConsoleRoute) => void;
  selectedSubscriptionId: string | null;
  openSubscription: (id: string) => void;
  selectedHarnessId: string | null;
  openHarness: (id: string) => void;
  selectedPluginId: string | null;
  selectedPluginMenuIndex: number | null;
  selectedPluginView: PluginViewTab;
  setSelectedPluginView: (view: PluginViewTab) => void;
  openPluginPage: (pluginId: string, menuIndex: number) => void;
  clearSelectedPluginPage: () => void;
  selectedLogRequestId: string | null;
  openLogForRequest: (requestId: string) => void;
  clearSelectedLogRequestId: () => void;

  theme: ThemeMode;
  setTheme: (t: ThemeMode) => void;
  overviewLens: OverviewLens;
  setOverviewLens: (l: OverviewLens) => void;
  dataMode: DataMode;
  setDataMode: (m: DataMode) => void;
  accessMode: AccessMode;
  setAccessMode: (m: AccessMode) => void;
  analyticsDiscoveryPending: boolean;
  backgroundAnalyticsError: string | null;
  rememberServer: boolean;
  setRememberServer: (remember: boolean) => void;
  keepSessionCredentials: boolean;
  setKeepSessionCredentials: (keep: boolean) => void;
  connectionVersion: number;
  isReturningServer: boolean;
  hasConfiguredServer: boolean;
  discoverySource: DiscoverySource;
  authenticated: boolean;
  signInLive: (
    conn: ConnectionConfig,
    options?:
      | boolean
      | {
          rememberUrls?: boolean;
          keepCredentialsInTab?: boolean;
          accessMode?: Exclude<AccessMode, 'demo'>;
          initialCaps?: ManagementCapabilities | null;
          initialHealth?: AnalyticsHealthResponse | null;
          pendingAnalytics?: PendingAnalyticsDiscovery;
        }
  ) => void;
  updateLiveConnection: (
    nextConn: ConnectionConfig,
    options?: { rememberUrls?: boolean; keepCredentialsInTab?: boolean; signal?: AbortSignal }
  ) => Promise<ConnectionUpdateResult>;
  enterSyntheticPreview: () => void;
  exitDemo: () => void;
  signOut: () => void;

  dateRange: DateRangePreset;
  setDateRange: (d: DateRangePreset) => void;
  providerId: string;
  setProviderId: (p: string) => void;
  subscriptionId: string;
  setSubscriptionId: (s: string) => void;
  harnessId: string;
  setHarnessId: (h: string) => void;
  projectId: string;
  setProjectId: (p: string) => void;
  allocationMethod: AllocationMethod | 'subscription_default';
  setAllocationMethod: (a: AllocationMethod | 'subscription_default') => void;
  globalSearch: string;
  setGlobalSearch: (q: string) => void;
  resetFilters: () => void;

  connection: ConnectionConfig;
  setConnection: (c: ConnectionConfig, rememberUrls?: boolean) => void;
  mgmtAdapter: ManagementApiAdapter;
  analyticsClient: AnalyticsClient;
  mgmtCaps: ManagementCapabilities | null;

  syntheticSnapshot: AnalyticsSnapshot;
  syntheticSchedules: PricingSchedule[];
  syntheticSubscriptions: Subscription[];
  upsertSyntheticPricing: (sched: PricingSchedule) => void;
  upsertSyntheticSubscription: (sub: Subscription) => void;
  syntheticCatalog: {
    providers: typeof PROVIDERS;
    harnesses: typeof HARNESSES;
    accounts: typeof UPSTREAM_ACCOUNTS;
    identities: typeof CLIENT_IDENTITIES;
    plugins: typeof INITIAL_PLUGINS;
    collectionHealth: typeof BASE_COLLECTION_HEALTH;
  };

  liveHealth: AnalyticsHealthResponse | null;
  liveSummary: LiveSummaryPayload | null;
  liveRequests: Array<Record<string, unknown>>;
  liveSubscriptions: SubscriptionDTO[];
  liveUpstreamAccounts: UpstreamAccountDTO[];
  livePricing: PricingScheduleDTO[];
  liveUnpricedModels: UnpricedObservedModelDTO[];
  livePricingSyncStatus: PricingSyncStatusResponse | null;
  liveIdentities: ClientIdentityDTO[];
  liveSSEEvents: Array<Record<string, unknown>>;
  liveLoading: boolean;
  liveError: string | null;
  liveStale: boolean;
  liveLastUpdatedAt: number | null;
  refreshLive: () => Promise<void>;
}

const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function dateRangeToMs(preset: DateRangePreset): { startMs: number; endMs: number } {
  const days = presetToDays(preset);
  const endMs = Date.now();
  const startMs = endMs - days * 24 * 3600 * 1000;
  return { startMs, endMs };
}

export const ConsoleProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const qs = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const qsMode = qs?.get('mode');
  const savedMode =
    typeof window !== 'undefined' ? window.sessionStorage.getItem('cpa_console_mode') : null;
  const savedAccess =
    typeof window !== 'undefined' ? window.sessionStorage.getItem('cpa_console_access_mode') : null;
  const initialMode: DataMode =
    qsMode === 'live'
      ? 'live'
      : qsMode === 'synthetic'
      ? 'synthetic'
      : savedMode === 'live'
      ? 'live'
      : 'synthetic';
  const initialAccessMode: AccessMode =
    initialMode === 'synthetic'
      ? 'demo'
      : savedAccess === 'management_only' || savedAccess === 'analytics_only' || savedAccess === 'full'
      ? savedAccess
      : 'full';
  const hasSavedSession =
    typeof window !== 'undefined' && window.sessionStorage.getItem('cpa_console_authed') === '1';

  const initialConnBundle = useMemo(() => discoverInitialConnection(), []);
  const initialAuthed = qsMode === 'live' || qsMode === 'synthetic' || hasSavedSession;
  const initialParsedHash = useMemo<ParsedHashRoute | null>(() => {
    if (typeof window === 'undefined') return null;
    const fromLocation = parseHashRoute(window.location.hash);
    if (fromLocation) {
      if (!initialAuthed) {
        window.sessionStorage.setItem('cpa_console_pending_hash', fromLocation.rawHash);
      }
      return fromLocation;
    }
    const pending = window.sessionStorage.getItem('cpa_console_pending_hash');
    return pending ? parseHashRoute(pending) : null;
  }, [initialAuthed]);

  const [authenticated, setAuthenticated] = useState<boolean>(initialAuthed);
  const [accessMode, setAccessModeState] = useState<AccessMode>(initialAccessMode);
  const [route, setRouteState] = useState<ConsoleRoute>(
    initialParsedHash ? initialParsedHash.route : defaultRouteForAccessMode(initialAccessMode)
  );
  const [selectedSubscriptionId, setSelectedSubscriptionId] = useState<string | null>(
    initialParsedHash?.subscriptionId ?? null
  );
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(
    initialParsedHash?.harnessId ?? null
  );
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(
    initialParsedHash?.pluginId ?? null
  );
  const [selectedPluginMenuIndex, setSelectedPluginMenuIndex] = useState<number | null>(
    initialParsedHash?.pluginMenuIndex ?? null
  );
  const [selectedPluginView, setSelectedPluginViewState] = useState<PluginViewTab>(
    initialParsedHash?.pluginView ?? 'installed'
  );
  const [selectedLogRequestId, setSelectedLogRequestId] = useState<string | null>(
    initialParsedHash?.requestId ?? null
  );

  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [overviewLens, setOverviewLens] = useState<OverviewLens>('operations');
  const [dataMode, setDataModeState] = useState<DataMode>(initialMode);

  const clearSelectedPluginPage = useCallback(() => {
    setSelectedPluginId(null);
    setSelectedPluginMenuIndex(null);
  }, []);

  const clearSelectedLogRequestId = useCallback(() => {
    setSelectedLogRequestId(null);
  }, []);

  const syncWindowHash = useCallback(
    (
      nextRoute: ConsoleRoute,
      params?: {
        subscriptionId?: string | null;
        harnessId?: string | null;
        pluginId?: string | null;
        pluginMenuIndex?: number | null;
        pluginView?: PluginViewTab | null;
        requestId?: string | null;
      },
      replace = false
    ) => {
      if (typeof window === 'undefined') return;
      const targetHash = routeToHash(nextRoute, params);
      if (window.location.hash === targetHash) return;
      if (replace && typeof window.history?.replaceState === 'function') {
        window.history.replaceState(null, '', targetHash);
      } else {
        window.location.hash = targetHash;
      }
    },
    []
  );

  const setSelectedPluginView = useCallback(
    (view: PluginViewTab) => {
      setSelectedPluginViewState(view);
      setSelectedPluginId(null);
      setSelectedPluginMenuIndex(null);
      if (authenticated && route === 'plugins') {
        syncWindowHash('plugins', { pluginView: view });
      }
    },
    [authenticated, route, syncWindowHash]
  );

  const openPluginPage = useCallback(
    (pluginId: string, menuIndex: number) => {
      setSelectedPluginViewState('installed');
      setSelectedPluginId(pluginId);
      setSelectedPluginMenuIndex(menuIndex);
      setRouteState('plugins');
      if (authenticated) {
        syncWindowHash('plugins', { pluginId, pluginMenuIndex: menuIndex });
      }
    },
    [authenticated, syncWindowHash]
  );

  const openLogForRequest = useCallback(
    (requestId: string) => {
      setSelectedLogRequestId(requestId);
      setRouteState('logs');
      if (authenticated) {
        syncWindowHash('logs', { requestId });
      }
    },
    [authenticated, syncWindowHash]
  );

  const applyParsedHash = useCallback(
    (parsed: ParsedHashRoute, mode: AccessMode, allowDisallowedForNotice: boolean) => {
      if (parsed.subscriptionId) setSelectedSubscriptionId(parsed.subscriptionId);
      if (parsed.harnessId) setSelectedHarnessId(parsed.harnessId);
      if (parsed.pluginView) setSelectedPluginViewState(parsed.pluginView);
      if (parsed.pluginId) {
        setSelectedPluginId(parsed.pluginId);
        setSelectedPluginMenuIndex(parsed.pluginMenuIndex ?? null);
      } else if (parsed.route === 'plugins') {
        setSelectedPluginId(null);
        setSelectedPluginMenuIndex(null);
      }
      if (parsed.requestId) setSelectedLogRequestId(parsed.requestId);
      if (isRouteAllowedForAccessMode(parsed.route, mode) || allowDisallowedForNotice) {
        setRouteState(parsed.route);
      } else {
        setRouteState(defaultRouteForAccessMode(mode));
      }
    },
    []
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (!parsed) return;
      if (!authenticated) {
        window.sessionStorage.setItem('cpa_console_pending_hash', parsed.rawHash);
        return;
      }
      applyParsedHash(parsed, accessMode, true);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [authenticated, accessMode, applyParsedHash]);

  const setRoute = useCallback(
    (next: ConsoleRoute) => {
      const resolved = isRouteAllowedForAccessMode(next, accessMode)
        ? next
        : defaultRouteForAccessMode(accessMode);
      setRouteState(resolved);
      if (authenticated) {
        syncWindowHash(resolved, {
          subscriptionId: resolved === 'subscription-detail' ? selectedSubscriptionId : null,
          harnessId: resolved === 'harness-detail' ? selectedHarnessId : null,
        });
      }
    },
    [accessMode, authenticated, syncWindowHash, selectedSubscriptionId, selectedHarnessId]
  );

  const setAccessMode = useCallback((m: AccessMode) => {
    setAccessModeState(m);
    setRouteState((prev) => (isRouteAllowedForAccessMode(prev, m) ? prev : defaultRouteForAccessMode(m)));
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_access_mode', m);
    }
  }, []);

  const setDataMode = useCallback((m: DataMode) => {
    setDataModeState(m);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_mode', m);
    }
  }, []);

  const [dateRange, setDateRange] = useState<DateRangePreset>('30d');
  const [providerId, setProviderId] = useState<string>('all');
  const [subscriptionId, setSubscriptionId] = useState<string>('all');
  const [harnessId, setHarnessId] = useState<string>('all');
  const [projectId, setProjectId] = useState<string>('all');
  const [allocationMethod, setAllocationMethod] = useState<AllocationMethod | 'subscription_default'>('subscription_default');
  const [globalSearch, setGlobalSearch] = useState<string>('');

  const resetFilters = useCallback(() => {
    setProviderId('all');
    setSubscriptionId('all');
    setHarnessId('all');
    setProjectId('all');
    setGlobalSearch('');
  }, []);

  const [connection, setConnectionState] = useState<ConnectionConfig>(initialConnBundle.conn);
  const [connectionVersion, setConnectionVersion] = useState<number>(1);
  const [rememberServer, setRememberServerState] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const savedPref = window.sessionStorage.getItem('cpa_console_remember_server');
    if (savedPref === '0') return false;
    if (savedPref === '1') return true;
    return true;
  });
  const [keepSessionCredentials, setKeepSessionCredentialsState] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.sessionStorage.getItem('cpa_console_keep_creds') === '1';
  });
  const setRememberServer = useCallback((remember: boolean) => {
    setRememberServerState(remember);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_remember_server', remember ? '1' : '0');
      if (!remember) {
        window.localStorage.removeItem('cpa_console_conn');
        setIsReturningServer(false);
      }
    }
  }, []);
  const setKeepSessionCredentials = useCallback((keep: boolean) => {
    setKeepSessionCredentialsState(keep);
    if (typeof window !== 'undefined') {
      if (keep) {
        window.sessionStorage.setItem('cpa_console_keep_creds', '1');
      } else {
        window.sessionStorage.removeItem('cpa_console_keep_creds');
        window.sessionStorage.removeItem('cpa_mgmt_key');
        window.sessionStorage.removeItem('cpa_analytics_tok');
        window.sessionStorage.removeItem('cpa_console_authed');
      }
    }
  }, []);
  const [isReturningServer, setIsReturningServer] = useState<boolean>(initialConnBundle.isReturningServer);
  const [hasConfiguredServer, setHasConfiguredServer] = useState<boolean>(initialConnBundle.hasConfiguredServer);
  const [mgmtCaps, setMgmtCaps] = useState<ManagementCapabilities | null>(null);
  const [analyticsDiscoveryPending, setAnalyticsDiscoveryPending] = useState<boolean>(false);
  const [backgroundAnalyticsError, setBackgroundAnalyticsError] = useState<string | null>(null);

  const sessionEpochRef = useRef<number>(1);
  const sessionAbortRef = useRef<AbortController>(new AbortController());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const bgAnalyticsAbortRef = useRef<AbortController | null>(null);
  const settingsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      sessionAbortRef.current.abort();
      refreshAbortRef.current?.abort();
      bgAnalyticsAbortRef.current?.abort();
      settingsAbortRef.current?.abort();
    };
  }, []);

  const [syntheticSchedules, setSyntheticSchedules] = useState<PricingSchedule[]>(() => [...PRICING_SCHEDULES]);
  const [syntheticSubscriptions, setSyntheticSubscriptions] = useState<Subscription[]>(() => [...SUBSCRIPTIONS]);

  const [liveHealth, setLiveHealth] = useState<AnalyticsHealthResponse | null>(null);
  const [liveSummary, setLiveSummary] = useState<LiveSummaryPayload | null>(null);
  const [liveRequests, setLiveRequests] = useState<Array<Record<string, unknown>>>([]);
  const [liveSubscriptions, setLiveSubscriptions] = useState<SubscriptionDTO[]>([]);
  const [liveUpstreamAccounts, setLiveUpstreamAccounts] = useState<UpstreamAccountDTO[]>([]);
  const [livePricing, setLivePricing] = useState<PricingScheduleDTO[]>([]);
  const [liveUnpricedModels, setLiveUnpricedModels] = useState<UnpricedObservedModelDTO[]>([]);
  const [livePricingSyncStatus, setLivePricingSyncStatus] = useState<PricingSyncStatusResponse | null>(null);
  const [liveIdentities, setLiveIdentities] = useState<ClientIdentityDTO[]>([]);
  const [liveSSEEvents, setLiveSSEEvents] = useState<Array<Record<string, unknown>>>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveStale, setLiveStale] = useState(false);
  const [liveLastUpdatedAt, setLiveLastUpdatedAt] = useState<number | null>(null);

  const clearServerScopedData = useCallback(() => {
    setLiveSummary(null);
    setLiveHealth(null);
    setLiveRequests([]);
    setLiveSubscriptions([]);
    setLiveUpstreamAccounts([]);
    setLivePricing([]);
    setLiveUnpricedModels([]);
    setLivePricingSyncStatus(null);
    setLiveIdentities([]);
    setLiveSSEEvents([]);
    setLiveError(null);
    setLiveStale(false);
    setLiveLastUpdatedAt(null);
    setSelectedSubscriptionId(null);
    setSelectedHarnessId(null);
    setProviderId('all');
    setSubscriptionId('all');
    setHarnessId('all');
    setProjectId('all');
    setGlobalSearch('');
    setConnectionVersion((v) => v + 1);
  }, []);

  const setConnection = useCallback((next: ConnectionConfig, rememberUrls?: boolean, keepCreds?: boolean) => {
    const shouldRemember = rememberUrls ?? rememberServer;
    const shouldKeepCreds = keepCreds ?? keepSessionCredentials;
    setRememberServerState(shouldRemember);
    setKeepSessionCredentialsState(shouldKeepCreds);
    setConnectionState(next);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_remember_server', shouldRemember ? '1' : '0');
      if (shouldRemember) {
        window.localStorage.setItem(
          'cpa_console_conn',
          JSON.stringify({
            proxyBaseUrl: next.proxyBaseUrl,
            analyticsBaseUrl: next.analyticsBaseUrl,
            serverName: next.serverName ?? '',
          })
        );
        if (sanitizeHttpUrl(next.proxyBaseUrl)) {
          setIsReturningServer(true);
          setHasConfiguredServer(true);
        }
      } else {
        window.localStorage.removeItem('cpa_console_conn');
        setIsReturningServer(false);
      }
      // 01.2: Only persist credentials in per-tab sessionStorage when explicitly opted in!
      if (shouldKeepCreds) {
        window.sessionStorage.setItem('cpa_console_keep_creds', '1');
        window.sessionStorage.setItem('cpa_mgmt_key', next.proxyMgmtKey);
        window.sessionStorage.setItem('cpa_analytics_tok', next.analyticsToken);
      } else {
        window.sessionStorage.removeItem('cpa_console_keep_creds');
        window.sessionStorage.removeItem('cpa_mgmt_key');
        window.sessionStorage.removeItem('cpa_analytics_tok');
      }
    }
  }, [rememberServer, keepSessionCredentials]);

  const createAbortableFetch = useCallback((extraSignal?: AbortSignal): typeof fetch => {
    return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const sessionSignal = sessionAbortRef.current.signal;
      if (sessionSignal.aborted || extraSignal?.aborted || init?.signal?.aborted) {
        return Promise.reject(new DOMException('Request cancelled', 'AbortError'));
      }
      const signals: AbortSignal[] = [sessionSignal];
      if (extraSignal) signals.push(extraSignal);
      if (init?.signal) signals.push(init.signal);
      if (signals.length === 1) {
        return globalThis.fetch(input, { ...init, signal: sessionSignal });
      }
      const combined = new AbortController();
      const onAbort = () => combined.abort();
      for (const s of signals) {
        s.addEventListener('abort', onAbort, { once: true });
      }
      return globalThis.fetch(input, { ...init, signal: combined.signal }).finally(() => {
        for (const s of signals) {
          s.removeEventListener('abort', onAbort);
        }
      });
    };
  }, []);

  const sessionFetch = useMemo(() => createAbortableFetch(), [createAbortableFetch]);

  const mgmtAdapter = useMemo(
    () =>
      new ManagementApiAdapter({
        baseUrl: connection.proxyBaseUrl,
        managementKey: connection.proxyMgmtKey,
        fetchImpl: sessionFetch,
      }),
    [connection.proxyBaseUrl, connection.proxyMgmtKey, sessionFetch]
  );

  const analyticsClient = useMemo(
    () =>
      new AnalyticsClient({
        baseUrl: connection.analyticsBaseUrl,
        apiToken: connection.analyticsToken,
        fetchImpl: sessionFetch,
      }),
    [connection.analyticsBaseUrl, connection.analyticsToken, sessionFetch]
  );

  const syntheticEvents = useMemo(() => getSyntheticEvents(syntheticSchedules), [syntheticSchedules]);

  const syntheticSnapshot = useMemo(() => {
    const base = createDefaultFilter(dateRange);
    const days = presetToDays(dateRange);
    return computeAnalyticsSnapshot(
      syntheticEvents,
      {
        ...base,
        preset: dateRange,
        startMs: ANCHOR_NOW_MS - days * DAY_MS,
        endMs: ANCHOR_NOW_MS,
        providerId,
        subscriptionId,
        harnessId,
        projectId,
        allocationMethodOverride: allocationMethod,
      },
      syntheticSubscriptions
    );
  }, [syntheticEvents, dateRange, providerId, subscriptionId, harnessId, projectId, allocationMethod, syntheticSubscriptions]);

  const upsertSyntheticPricing = useCallback((sched: PricingSchedule) => {
    setSyntheticSchedules((prev) => {
      const idx = prev.findIndex((p) => p.id === sched.id || (p.providerId === sched.providerId && p.modelId === sched.modelId));
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = sched;
        return copy;
      }
      return [...prev, sched];
    });
  }, []);

  const upsertSyntheticSubscription = useCallback((sub: Subscription) => {
    setSyntheticSubscriptions((prev) => {
      const idx = prev.findIndex((s) => s.id === sub.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = sub;
        return copy;
      }
      return [...prev, sub];
    });
  }, []);

  const refreshLive = useCallback(async () => {
    if (dataMode !== 'live') return;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const epochAtStart = sessionEpochRef.current;

    const reqFetch = createAbortableFetch(controller.signal);
    const reqAnalytics = new AnalyticsClient({
      baseUrl: connection.analyticsBaseUrl,
      apiToken: connection.analyticsToken,
      fetchImpl: reqFetch,
    });
    const reqMgmt = new ManagementApiAdapter({
      baseUrl: connection.proxyBaseUrl,
      managementKey: connection.proxyMgmtKey,
      fetchImpl: reqFetch,
    });

    setLiveLoading(true);
    setLiveError(null);

    if (accessMode !== 'management_only') {
      try {
        const { startMs, endMs } = dateRangeToMs(dateRange);
        const [status, summary, reqs, subs, accts, pricing, idents] = await Promise.all([
          reqAnalytics.getStatus(),
          reqAnalytics.getSummary({
            startMs,
            endMs,
            providerId,
            subscriptionId,
            harnessId,
            projectId,
            allocationMethod,
          }),
          reqAnalytics.listRequests({
            startMs,
            endMs,
            limit: 100,
            providerId,
            subscriptionId,
            harnessId,
            projectId,
          }),
          reqAnalytics.listSubscriptions(),
          reqAnalytics.listUpstreamAccounts(),
          reqAnalytics.listPricing(),
          reqAnalytics.listClientIdentities(),
        ]);
        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart) {
          return;
        }
        setLiveHealth(status);
        setLiveSummary(summary as unknown as LiveSummaryPayload);
        setLiveRequests(reqs.events);
        setLiveSubscriptions(subs.subscriptions);
        setLiveUpstreamAccounts(accts.accounts ?? []);
        setLivePricing(pricing.schedules);
        setLiveUnpricedModels(pricing.unpriced_models ?? []);
        setLivePricingSyncStatus(pricing.sync_status ?? null);
        setLiveIdentities(idents.identities);
        setLiveStale(false);
        setLiveLastUpdatedAt(Date.now());
      } catch (err) {
        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart || isAbortOrTimeoutError(err)) {
          return;
        }
        setLiveError(err instanceof Error ? err.message : 'Unable to reach Analytics Service');
        setLiveStale(true);
      }
    }

    if (connection.proxyMgmtKey && accessMode !== 'analytics_only') {
      try {
        const caps = await reqMgmt.detectCapabilities();
        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart) {
          return;
        }
        setMgmtCaps(caps);
      } catch (err) {
        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart || isAbortOrTimeoutError(err)) {
          return;
        }
        setMgmtCaps(null);
      }
    }
    if (!controller.signal.aborted && sessionEpochRef.current === epochAtStart) {
      setLiveLoading(false);
    }
  }, [
    dataMode,
    accessMode,
    dateRange,
    providerId,
    subscriptionId,
    harnessId,
    projectId,
    allocationMethod,
    connection.analyticsBaseUrl,
    connection.analyticsToken,
    connection.proxyBaseUrl,
    connection.proxyMgmtKey,
    createAbortableFetch,
  ]);

  useEffect(() => {
    if (authenticated && dataMode === 'live') {
      void refreshLive();
    }
  }, [authenticated, dataMode, refreshLive]);

  useEffect(() => {
    if (!authenticated || dataMode !== 'live' || accessMode === 'management_only') return;
    try {
      const unsub = analyticsClient.subscribeLive((evt) => {
        setLiveSSEEvents((prev) => [evt, ...prev].slice(0, 60));
      });
      return unsub;
    } catch {
      return undefined;
    }
  }, [authenticated, dataMode, accessMode, analyticsClient]);

  const signInLive = useCallback(
    (
      nextConn: ConnectionConfig,
      options?:
        | boolean
        | {
            rememberUrls?: boolean;
            keepCredentialsInTab?: boolean;
            accessMode?: Exclude<AccessMode, 'demo'>;
            initialCaps?: ManagementCapabilities | null;
            initialHealth?: AnalyticsHealthResponse | null;
            pendingAnalytics?: PendingAnalyticsDiscovery;
          }
    ) => {
      bgAnalyticsAbortRef.current?.abort();
      bgAnalyticsAbortRef.current = null;
      settingsAbortRef.current?.abort();
      settingsAbortRef.current = null;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;

      sessionEpochRef.current += 1;
      const currentEpoch = sessionEpochRef.current;

      const rememberUrls = typeof options === 'boolean' ? options : (options?.rememberUrls ?? rememberServer);
      const keepCreds =
        typeof options === 'object' && options?.keepCredentialsInTab !== undefined
          ? options.keepCredentialsInTab
          : keepSessionCredentials;
      const nextAccess: Exclude<AccessMode, 'demo'> =
        typeof options === 'object' && options?.accessMode ? options.accessMode : 'full';
      const serverChanged =
        (sanitizeHttpUrl(nextConn.proxyBaseUrl) ?? nextConn.proxyBaseUrl.trim()) !==
          (sanitizeHttpUrl(connection.proxyBaseUrl) ?? connection.proxyBaseUrl.trim()) ||
        (sanitizeHttpUrl(nextConn.analyticsBaseUrl) ?? nextConn.analyticsBaseUrl.trim()) !==
          (sanitizeHttpUrl(connection.analyticsBaseUrl) ?? connection.analyticsBaseUrl.trim()) ||
        nextConn.proxyMgmtKey !== connection.proxyMgmtKey ||
        nextConn.analyticsToken !== connection.analyticsToken;
      if (serverChanged) {
        clearServerScopedData();
      }
      setConnection(nextConn, rememberUrls, keepCreds);
      setDataMode('live');
      setAccessMode(nextAccess);
      setBackgroundAnalyticsError(null);
      if (typeof options === 'object' && options?.initialCaps !== undefined) {
        setMgmtCaps(options.initialCaps);
      }
      if (typeof options === 'object' && options?.initialHealth !== undefined) {
        setLiveHealth(options.initialHealth);
      }
      setAuthenticated(true);
      const pending = typeof options === 'object' ? options?.pendingAnalytics : undefined;
      const pendingRaw =
        typeof window !== 'undefined'
          ? parseHashRoute(window.location.hash)?.rawHash ??
            window.sessionStorage.getItem('cpa_console_pending_hash')
          : null;
      const parsedPending = pendingRaw ? parseHashRoute(pendingRaw) : null;
      if (parsedPending) {
        if (isRouteAllowedForAccessMode(parsedPending.route, nextAccess)) {
          applyParsedHash(parsedPending, nextAccess, false);
          syncWindowHash(
            parsedPending.route,
            {
              subscriptionId: parsedPending.subscriptionId,
              harnessId: parsedPending.harnessId,
              pluginId: parsedPending.pluginId,
              pluginMenuIndex: parsedPending.pluginMenuIndex,
            },
            true
          );
          if (typeof window !== 'undefined') {
            window.sessionStorage.removeItem('cpa_console_pending_hash');
          }
        } else if (pending && nextAccess === 'management_only') {
          // Keep pending hash while background analytics discovery finishes
          setRouteState(defaultRouteForAccessMode(nextAccess));
        } else {
          // Honor access-mode check explicitly so App renders permission_denied notice
          applyParsedHash(parsedPending, nextAccess, true);
          if (typeof window !== 'undefined') {
            window.sessionStorage.removeItem('cpa_console_pending_hash');
          }
        }
      } else {
        const def = defaultRouteForAccessMode(nextAccess);
        setRouteState(def);
        syncWindowHash(def, undefined, true);
      }
      if (typeof window !== 'undefined') {
        if (keepCreds) {
          window.sessionStorage.setItem('cpa_console_authed', '1');
        } else {
          window.sessionStorage.removeItem('cpa_console_authed');
        }
        window.sessionStorage.setItem('cpa_console_mode', 'live');
        window.sessionStorage.setItem('cpa_console_access_mode', nextAccess);
      }

      if (pending && nextAccess === 'management_only') {
        bgAnalyticsAbortRef.current = pending.controller;
        setAnalyticsDiscoveryPending(true);
        void pending.promise
          .then((aRes) => {
            if (sessionEpochRef.current !== currentEpoch || pending.controller.signal.aborted) {
              return;
            }
            if (bgAnalyticsAbortRef.current === pending.controller) {
              bgAnalyticsAbortRef.current = null;
            }
            setAnalyticsDiscoveryPending(false);
            if (aRes.status === 'connected') {
              setLiveHealth(aRes.health);
              setBackgroundAnalyticsError(null);
              setAccessMode('full');
              if (typeof window !== 'undefined') {
                const deferred = window.sessionStorage.getItem('cpa_console_pending_hash');
                const parsedDeferred = deferred ? parseHashRoute(deferred) : null;
                if (parsedDeferred) {
                  window.sessionStorage.removeItem('cpa_console_pending_hash');
                  applyParsedHash(parsedDeferred, 'full', false);
                  syncWindowHash(parsedDeferred.route, {
                    subscriptionId: parsedDeferred.subscriptionId,
                    harnessId: parsedDeferred.harnessId,
                    pluginId: parsedDeferred.pluginId,
                    pluginMenuIndex: parsedDeferred.pluginMenuIndex,
                  }, true);
                }
              }
            } else if (aRes.status === 'auth_failed') {
              setBackgroundAnalyticsError(aRes.userMessage);
            }
          })
          .catch(() => {
            if (sessionEpochRef.current !== currentEpoch) return;
            if (bgAnalyticsAbortRef.current === pending.controller) {
              bgAnalyticsAbortRef.current = null;
            }
            setAnalyticsDiscoveryPending(false);
          });
      } else {
        setAnalyticsDiscoveryPending(false);
      }
    },
    [setConnection, setDataMode, setAccessMode, keepSessionCredentials, rememberServer, connection.proxyBaseUrl, connection.analyticsBaseUrl, connection.proxyMgmtKey, connection.analyticsToken, clearServerScopedData, applyParsedHash, syncWindowHash]
  );

  const updateLiveConnection = useCallback(
    async (
      nextConn: ConnectionConfig,
      options?: { rememberUrls?: boolean; keepCredentialsInTab?: boolean; signal?: AbortSignal }
    ): Promise<ConnectionUpdateResult> => {
      settingsAbortRef.current?.abort();
      const controller = new AbortController();
      settingsAbortRef.current = controller;
      const epochAtStart = sessionEpochRef.current;

      const onExternalAbort = () => controller.abort();
      if (options?.signal) {
        if (options.signal.aborted) {
          controller.abort();
        } else {
          options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const notConfiguredProxy: ProxyProbeResult = {
        status: 'not_configured',
        shortLabel: 'Not configured',
        userMessage: 'CLIProxyAPI management is not configured.',
        technicalDetail: 'Proxy server URL or management key was omitted.',
        capabilities: null,
      };
      const notConfiguredAnalytics: AnalyticsProbeResult = {
        status: 'not_configured',
        shortLabel: 'Not configured',
        userMessage: 'Analytics service is not configured.',
        technicalDetail: 'Analytics service URL was omitted.',
        health: null,
      };

      const cleanProxyRaw = nextConn.proxyBaseUrl.trim();
      const cleanMgmtKey = nextConn.proxyMgmtKey.trim();
      const cleanAnalyticsRaw = nextConn.analyticsBaseUrl.trim();
      const cleanAnalyticsTok = nextConn.analyticsToken.trim();

      const pUrlErr = validateServerUrl(cleanProxyRaw, false);
      const aUrlErr = validateServerUrl(cleanAnalyticsRaw, false);

      try {
        if (pUrlErr || aUrlErr) {
          return {
            ok: false,
            accessMode,
            message: pUrlErr ?? aUrlErr ?? 'Enter valid server addresses.',
            proxyProbe: pUrlErr
              ? {
                  status: 'unreachable',
                  shortLabel: 'Invalid URL',
                  userMessage: pUrlErr,
                  technicalDetail: pUrlErr,
                  capabilities: null,
                }
              : notConfiguredProxy,
            analyticsProbe: aUrlErr
              ? {
                  status: 'unavailable',
                  shortLabel: 'Invalid URL',
                  userMessage: aUrlErr,
                  technicalDetail: aUrlErr,
                  health: null,
                }
              : notConfiguredAnalytics,
          };
        }

        const cleanProxyUrl = sanitizeHttpUrl(cleanProxyRaw) ?? '';
        const cleanAnalyticsUrl = sanitizeHttpUrl(cleanAnalyticsRaw) ?? '';

        const hasExistingMgmt = accessMode === 'full' || accessMode === 'management_only';
        const proxyMissingKeyWhileConfigured = Boolean(cleanProxyUrl && !cleanMgmtKey && hasExistingMgmt);
        const shouldProbeProxy = Boolean(cleanProxyUrl && cleanMgmtKey);
        const shouldProbeAnalytics = Boolean(cleanAnalyticsUrl);

        if (!shouldProbeProxy && !shouldProbeAnalytics) {
          return {
            ok: false,
            accessMode,
            message: 'Enter a valid proxy server with management key or an analytics service address. Previous working connection preserved.',
            proxyProbe: notConfiguredProxy,
            analyticsProbe: notConfiguredAnalytics,
          };
        }

        const proxyPromise: Promise<ProxyProbeResult> = proxyMissingKeyWhileConfigured
          ? Promise.resolve({
              status: 'auth_failed',
              shortLabel: 'Key required',
              userMessage: 'Enter a CLIProxyAPI management key, or clear the proxy URL to switch to analytics-only mode.',
              technicalDetail: 'Management key was cleared while a proxy URL remained configured.',
              capabilities: null,
            })
          : shouldProbeProxy
          ? probeProxyService(cleanProxyUrl, cleanMgmtKey, { signal: controller.signal })
          : Promise.resolve(notConfiguredProxy);

        const analyticsPromise: Promise<AnalyticsProbeResult> = shouldProbeAnalytics
          ? probeAnalyticsService(cleanAnalyticsUrl, cleanAnalyticsTok, { signal: controller.signal })
          : Promise.resolve(notConfiguredAnalytics);

        const [pRes, aRes] = await Promise.all([proxyPromise, analyticsPromise]);

        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart) {
          return {
            ok: false,
            cancelled: true,
            accessMode,
            message: 'Connection validation cancelled.',
            proxyProbe: pRes,
            analyticsProbe: aRes,
          };
        }

        const proxyOk = pRes.status === 'connected';
        const analyticsOk = aRes.status === 'connected';
        const proxyAttempted = pRes.status !== 'not_configured';
        const analyticsAttempted = aRes.status !== 'not_configured';

        if ((!proxyOk && !analyticsOk) || (proxyAttempted && !proxyOk) || (analyticsAttempted && !analyticsOk)) {
          const failureMessages: string[] = [];
          if (proxyAttempted && !proxyOk) failureMessages.push(pRes.userMessage);
          if (analyticsAttempted && !analyticsOk) failureMessages.push(aRes.userMessage);
          const technicalDetail = [
            proxyAttempted ? pRes.technicalDetail : '',
            analyticsAttempted ? aRes.technicalDetail : '',
          ]
            .filter(Boolean)
            .join(' ');
          return {
            ok: false,
            accessMode,
            message: `${failureMessages.join(' ')} Your previous working connection has been preserved.`,
            proxyProbe: pRes,
            analyticsProbe: aRes,
            technicalDetail: technicalDetail || undefined,
          };
        }

        const nextAccessMode: Exclude<AccessMode, 'demo'> =
          proxyOk && analyticsOk ? 'full' : proxyOk ? 'management_only' : 'analytics_only';

        const committedConn: ConnectionConfig = {
          proxyBaseUrl: cleanProxyUrl || connection.proxyBaseUrl,
          proxyMgmtKey: proxyOk ? cleanMgmtKey : '',
          analyticsBaseUrl: cleanAnalyticsUrl,
          analyticsToken: analyticsOk ? cleanAnalyticsTok : '',
          serverName: nextConn.serverName?.trim() ?? connection.serverName ?? '',
        };

        const serverChanged =
          (sanitizeHttpUrl(committedConn.proxyBaseUrl) ?? committedConn.proxyBaseUrl.trim()) !==
            (sanitizeHttpUrl(connection.proxyBaseUrl) ?? connection.proxyBaseUrl.trim()) ||
          (sanitizeHttpUrl(committedConn.analyticsBaseUrl) ?? committedConn.analyticsBaseUrl.trim()) !==
            (sanitizeHttpUrl(connection.analyticsBaseUrl) ?? connection.analyticsBaseUrl.trim()) ||
          committedConn.proxyMgmtKey !== connection.proxyMgmtKey ||
          committedConn.analyticsToken !== connection.analyticsToken;

        bgAnalyticsAbortRef.current?.abort();
        bgAnalyticsAbortRef.current = null;
        refreshAbortRef.current?.abort();
        refreshAbortRef.current = null;
        setAnalyticsDiscoveryPending(false);
        setBackgroundAnalyticsError(null);

        if (serverChanged) {
          sessionEpochRef.current += 1;
          clearServerScopedData();
        }

        const effectiveRemember = options?.rememberUrls ?? rememberServer;
        const effectiveKeepCreds = options?.keepCredentialsInTab ?? keepSessionCredentials;
        setConnection(committedConn, effectiveRemember, effectiveKeepCreds);
        setDataMode('live');
        setAccessMode(nextAccessMode);
        setMgmtCaps(proxyOk ? pRes.capabilities : null);
        setLiveHealth(analyticsOk ? aRes.health : null);
        setLiveError(null);
        setLiveStale(false);
        setAuthenticated(true);
        if (typeof window !== 'undefined') {
          if (effectiveKeepCreds) {
            window.sessionStorage.setItem('cpa_console_authed', '1');
          } else {
            window.sessionStorage.removeItem('cpa_console_authed');
          }
          window.sessionStorage.setItem('cpa_console_mode', 'live');
          window.sessionStorage.setItem('cpa_console_access_mode', nextAccessMode);
        }

        const modeLabel =
          nextAccessMode === 'full'
            ? 'Full access'
            : nextAccessMode === 'management_only'
            ? 'Management only'
            : 'Analytics only';
        return {
          ok: true,
          accessMode: nextAccessMode,
          message: `Connection verified and updated — active mode is now ${modeLabel}.`,
          proxyProbe: pRes,
          analyticsProbe: aRes,
        };
      } catch (err) {
        if (controller.signal.aborted || sessionEpochRef.current !== epochAtStart || isAbortOrTimeoutError(err)) {
          return {
            ok: false,
            cancelled: true,
            accessMode,
            message: 'Connection validation cancelled.',
            proxyProbe: notConfiguredProxy,
            analyticsProbe: notConfiguredAnalytics,
          };
        }
        return {
          ok: false,
          accessMode,
          message: `${err instanceof Error ? err.message : 'Unable to validate connection.'} Your previous working connection has been preserved.`,
          proxyProbe: notConfiguredProxy,
          analyticsProbe: notConfiguredAnalytics,
        };
      } finally {
        if (options?.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
        if (settingsAbortRef.current === controller) {
          settingsAbortRef.current = null;
        }
      }
    },
    [
      accessMode,
      clearServerScopedData,
      connection.analyticsBaseUrl,
      connection.proxyBaseUrl,
      connection.serverName,
      rememberServer,
      keepSessionCredentials,
      setAccessMode,
      setConnection,
      setDataMode,
    ]
  );

  const enterSyntheticPreview = useCallback(() => {
    bgAnalyticsAbortRef.current?.abort();
    bgAnalyticsAbortRef.current = null;
    settingsAbortRef.current?.abort();
    settingsAbortRef.current = null;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    setAnalyticsDiscoveryPending(false);
    setBackgroundAnalyticsError(null);
    setDataMode('synthetic');
    setAccessMode('demo');
    setAuthenticated(true);
    const pendingRaw =
      typeof window !== 'undefined'
        ? parseHashRoute(window.location.hash)?.rawHash ??
          window.sessionStorage.getItem('cpa_console_pending_hash')
        : null;
    const parsedPending = pendingRaw ? parseHashRoute(pendingRaw) : null;
    if (parsedPending) {
      applyParsedHash(parsedPending, 'demo', false);
      syncWindowHash(parsedPending.route, {
        subscriptionId: parsedPending.subscriptionId,
        harnessId: parsedPending.harnessId,
        pluginId: parsedPending.pluginId,
        pluginMenuIndex: parsedPending.pluginMenuIndex,
      }, true);
      if (typeof window !== 'undefined') {
        window.sessionStorage.removeItem('cpa_console_pending_hash');
      }
    } else {
      setRouteState('overview');
      syncWindowHash('overview', undefined, true);
    }
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_authed', '1');
      window.sessionStorage.setItem('cpa_console_mode', 'synthetic');
      window.sessionStorage.setItem('cpa_console_access_mode', 'demo');
    }
  }, [setDataMode, setAccessMode, applyParsedHash, syncWindowHash]);

  const signOut = useCallback(() => {
    sessionEpochRef.current += 1;
    sessionAbortRef.current.abort();
    sessionAbortRef.current = new AbortController();
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    bgAnalyticsAbortRef.current?.abort();
    bgAnalyticsAbortRef.current = null;
    settingsAbortRef.current?.abort();
    settingsAbortRef.current = null;

    setAuthenticated(false);
    setAnalyticsDiscoveryPending(false);
    setBackgroundAnalyticsError(null);
    setMgmtCaps(null);
    setLiveSummary(null);
    setLiveHealth(null);
    setLiveRequests([]);
    setLiveSubscriptions([]);
    setLiveUpstreamAccounts([]);
    setLivePricing([]);
    setLiveUnpricedModels([]);
    setLivePricingSyncStatus(null);
    setLiveIdentities([]);
    setLiveSSEEvents([]);
    setLiveLoading(false);
    setLiveError(null);
    setLiveStale(false);
    setLiveLastUpdatedAt(null);
    setConnectionState((prev) => ({ ...prev, proxyMgmtKey: '', analyticsToken: '' }));
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('cpa_console_authed');
      window.sessionStorage.removeItem('cpa_console_keep_creds');
      window.sessionStorage.removeItem('cpa_console_mode');
      window.sessionStorage.removeItem('cpa_console_access_mode');
      window.sessionStorage.removeItem('cpa_console_pending_hash');
      window.sessionStorage.removeItem('cpa_mgmt_key');
      window.sessionStorage.removeItem('cpa_analytics_tok');
      if (window.location.hash && typeof window.history?.replaceState === 'function') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
    }
  }, []);

  const exitDemo = signOut;

  const openSubscription = useCallback(
    (id: string) => {
      setSelectedSubscriptionId(id);
      setRouteState('subscription-detail');
      if (authenticated) {
        syncWindowHash('subscription-detail', { subscriptionId: id });
      }
    },
    [authenticated, syncWindowHash]
  );

  const openHarness = useCallback(
    (id: string) => {
      setSelectedHarnessId(id);
      setRouteState('harness-detail');
      if (authenticated) {
        syncWindowHash('harness-detail', { harnessId: id });
      }
    },
    [authenticated, syncWindowHash]
  );

  const syntheticCatalog = useMemo(
    () => ({
      providers: PROVIDERS,
      harnesses: HARNESSES,
      accounts: UPSTREAM_ACCOUNTS,
      identities: CLIENT_IDENTITIES,
      plugins: INITIAL_PLUGINS,
      collectionHealth: BASE_COLLECTION_HEALTH,
    }),
    []
  );

  const value: ConsoleContextValue = {
    route,
    setRoute,
    selectedSubscriptionId,
    openSubscription,
    selectedHarnessId,
    openHarness,
    selectedPluginId,
    selectedPluginMenuIndex,
    selectedPluginView,
    setSelectedPluginView,
    openPluginPage,
    clearSelectedPluginPage,
    selectedLogRequestId,
    openLogForRequest,
    clearSelectedLogRequestId,
    theme,
    setTheme,
    overviewLens,
    setOverviewLens,
    dataMode,
    setDataMode,
    accessMode,
    setAccessMode,
    analyticsDiscoveryPending,
    backgroundAnalyticsError,
    rememberServer,
    setRememberServer,
    keepSessionCredentials,
    setKeepSessionCredentials,
    connectionVersion,
    isReturningServer,
    hasConfiguredServer,
    discoverySource: initialConnBundle.source,
    authenticated,
    signInLive,
    updateLiveConnection,
    enterSyntheticPreview,
    exitDemo,
    signOut,
    dateRange,
    setDateRange,
    providerId,
    setProviderId,
    subscriptionId,
    setSubscriptionId,
    harnessId,
    setHarnessId,
    projectId,
    setProjectId,
    allocationMethod,
    setAllocationMethod,
    globalSearch,
    setGlobalSearch,
    resetFilters,
    connection,
    setConnection,
    mgmtAdapter,
    analyticsClient,
    mgmtCaps,
    syntheticSnapshot,
    syntheticSchedules,
    syntheticSubscriptions,
    upsertSyntheticPricing,
    upsertSyntheticSubscription,
    syntheticCatalog,
    liveHealth,
    liveSummary,
    liveRequests,
    liveSubscriptions,
    liveUpstreamAccounts,
    livePricing,
    liveUnpricedModels,
    livePricingSyncStatus,
    liveIdentities,
    liveSSEEvents,
    liveLoading,
    liveError,
    liveStale,
    liveLastUpdatedAt,
    refreshLive,
  };

  return <ConsoleContext.Provider value={value}>{children}</ConsoleContext.Provider>;
};

export function useConsole(): ConsoleContextValue {
  const ctx = useContext(ConsoleContext);
  if (!ctx) throw new Error('useConsole must be used inside ConsoleProvider');
  return ctx;
}
