import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  AnalyticsClient,
  ManagementApiAdapter,
} from '@cliproxy-finops/api-client';
import type {
  AnalyticsHealthResponse,
  ClientIdentityDTO,
  FinancialReportingStatus,
  ManagementCapabilities,
  PricingScheduleDTO,
  QuotaSnapshotDTO,
  RollupBackfillStatus,
  SubscriptionDTO,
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
  type AccessMode,
  type DiscoverySource,
  type StoredConnectionConfig,
} from './connectionDiscovery';

export type { AccessMode, DiscoverySource };
export type ConsoleRoute =
  | 'overview'
  | 'live'
  | 'subscriptions'
  | 'subscription-detail'
  | 'harnesses'
  | 'harness-detail'
  | 'financial'
  | 'tokens'
  | 'models'
  | 'requests'
  | 'providers'
  | 'credentials'
  | 'plugins'
  | 'pricing'
  | 'config'
  | 'logs'
  | 'settings';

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
    unpriced_requests?: number;
    total_tokens: number;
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
    attribution_coverage_pct: number;
    collection_completeness_pct?: number | null;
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
    }
  >;
  reconciliation: {
    actual_spend_micros: number | null;
    allocated_micros: number | null;
    unallocated_micros: number | null;
    filtered_allocated_micros?: number | null;
    residual_micros: number | null;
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
    cost_provenance: string;
    allocation_method_used?: string;
    allocation_status?: 'finalised' | 'provisional';
    confirmed_spend_micros?: number;
    configured_recurring_micros?: number;
    metered_payg_micros?: number;
    prorated_fee_micros: number;
    api_equiv_micros: number;
    net_savings_micros: number;
    break_even_ratio: number;
    requests: number;
    failed: number;
    total_tokens: number;
    unpriced_requests: number;
    subscription_actual_spend_micros?: number;
    subscription_api_equiv_micros?: number;
    subscription_total_requests?: number;
    subscription_total_tokens?: number;
    underutilized: boolean;
    harness_allocations?: Array<{
      harness_id: string;
      allocated_micros: number;
      api_equiv_micros: number;
      share_pct: number;
    }>;
    quota_snapshots?: QuotaSnapshotDTO[];
  }>;
  harnesses: Array<{
    harness_id: string;
    requests: number;
    failed: number;
    total_tokens: number;
    cache_hit_pct?: number;
    api_equiv_micros: number;
    allocated_micros: number;
    net_savings_micros: number;
    share_basis_points: number;
  }>;
  projects?: Array<{
    project_id: string;
    requests: number;
    total_tokens: number;
    api_equiv_micros: number;
    allocated_micros: number;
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

export interface ConsoleContextValue {
  route: ConsoleRoute;
  setRoute: (r: ConsoleRoute) => void;
  selectedSubscriptionId: string | null;
  openSubscription: (id: string) => void;
  selectedHarnessId: string | null;
  openHarness: (id: string) => void;

  theme: ThemeMode;
  setTheme: (t: ThemeMode) => void;
  overviewLens: OverviewLens;
  setOverviewLens: (l: OverviewLens) => void;
  dataMode: DataMode;
  setDataMode: (m: DataMode) => void;
  accessMode: AccessMode;
  setAccessMode: (m: AccessMode) => void;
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
          accessMode?: Exclude<AccessMode, 'demo'>;
          initialCaps?: ManagementCapabilities | null;
          initialHealth?: AnalyticsHealthResponse | null;
        }
  ) => void;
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
  allocationMethod: AllocationMethod | 'subscription_default';
  setAllocationMethod: (a: AllocationMethod | 'subscription_default') => void;
  globalSearch: string;
  setGlobalSearch: (q: string) => void;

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

  const [authenticated, setAuthenticated] = useState<boolean>(
    qsMode === 'live' || qsMode === 'synthetic' || hasSavedSession
  );
  const [accessMode, setAccessModeState] = useState<AccessMode>(initialAccessMode);
  const [route, setRoute] = useState<ConsoleRoute>(
    initialAccessMode === 'management_only' ? 'providers' : 'overview'
  );
  const [selectedSubscriptionId, setSelectedSubscriptionId] = useState<string | null>(null);
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);

  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [overviewLens, setOverviewLens] = useState<OverviewLens>('operations');
  const [dataMode, setDataModeState] = useState<DataMode>(initialMode);

  const setAccessMode = useCallback((m: AccessMode) => {
    setAccessModeState(m);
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
  const [allocationMethod, setAllocationMethod] = useState<AllocationMethod | 'subscription_default'>('subscription_default');
  const [globalSearch, setGlobalSearch] = useState<string>('');

  const [connection, setConnectionState] = useState<ConnectionConfig>(initialConnBundle.conn);
  const [mgmtCaps, setMgmtCaps] = useState<ManagementCapabilities | null>(null);

  const [syntheticSchedules, setSyntheticSchedules] = useState<PricingSchedule[]>(() => [...PRICING_SCHEDULES]);
  const [syntheticSubscriptions, setSyntheticSubscriptions] = useState<Subscription[]>(() => [...SUBSCRIPTIONS]);

  const [liveHealth, setLiveHealth] = useState<AnalyticsHealthResponse | null>(null);
  const [liveSummary, setLiveSummary] = useState<LiveSummaryPayload | null>(null);
  const [liveRequests, setLiveRequests] = useState<Array<Record<string, unknown>>>([]);
  const [liveSubscriptions, setLiveSubscriptions] = useState<SubscriptionDTO[]>([]);
  const [liveUpstreamAccounts, setLiveUpstreamAccounts] = useState<UpstreamAccountDTO[]>([]);
  const [livePricing, setLivePricing] = useState<PricingScheduleDTO[]>([]);
  const [liveIdentities, setLiveIdentities] = useState<ClientIdentityDTO[]>([]);
  const [liveSSEEvents, setLiveSSEEvents] = useState<Array<Record<string, unknown>>>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveStale, setLiveStale] = useState(false);
  const [liveLastUpdatedAt, setLiveLastUpdatedAt] = useState<number | null>(null);

  const setConnection = useCallback((next: ConnectionConfig, rememberUrls = true) => {
    setConnectionState(next);
    if (typeof window !== 'undefined') {
      if (rememberUrls) {
        window.localStorage.setItem(
          'cpa_console_conn',
          JSON.stringify({
            proxyBaseUrl: next.proxyBaseUrl,
            analyticsBaseUrl: next.analyticsBaseUrl,
            serverName: next.serverName ?? '',
          })
        );
      } else {
        window.localStorage.removeItem('cpa_console_conn');
      }
      window.sessionStorage.setItem('cpa_mgmt_key', next.proxyMgmtKey);
      window.sessionStorage.setItem('cpa_analytics_tok', next.analyticsToken);
    }
  }, []);

  const mgmtAdapter = useMemo(
    () =>
      new ManagementApiAdapter({
        baseUrl: connection.proxyBaseUrl,
        managementKey: connection.proxyMgmtKey,
      }),
    [connection.proxyBaseUrl, connection.proxyMgmtKey]
  );

  const analyticsClient = useMemo(
    () =>
      new AnalyticsClient({
        baseUrl: connection.analyticsBaseUrl,
        apiToken: connection.analyticsToken,
      }),
    [connection.analyticsBaseUrl, connection.analyticsToken]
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
        allocationMethodOverride: allocationMethod,
      },
      syntheticSubscriptions
    );
  }, [syntheticEvents, dateRange, providerId, subscriptionId, harnessId, allocationMethod, syntheticSubscriptions]);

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
    setLiveLoading(true);
    setLiveError(null);

    if (accessMode !== 'management_only') {
      try {
        const { startMs, endMs } = dateRangeToMs(dateRange);
        const [status, summary, reqs, subs, accts, pricing, idents] = await Promise.all([
          analyticsClient.getStatus(),
          analyticsClient.getSummary({
            startMs,
            endMs,
            providerId,
            subscriptionId,
            harnessId,
            allocationMethod,
          }),
          analyticsClient.listRequests({
            startMs,
            endMs,
            limit: 100,
            providerId,
            subscriptionId,
            harnessId,
          }),
          analyticsClient.listSubscriptions(),
          analyticsClient.listUpstreamAccounts(),
          analyticsClient.listPricing(),
          analyticsClient.listClientIdentities(),
        ]);
        setLiveHealth(status);
        setLiveSummary(summary as unknown as LiveSummaryPayload);
        setLiveRequests(reqs.events);
        setLiveSubscriptions(subs.subscriptions);
        setLiveUpstreamAccounts(accts.accounts ?? []);
        setLivePricing(pricing.schedules);
        setLiveIdentities(idents.identities);
        setLiveStale(false);
        setLiveLastUpdatedAt(Date.now());
      } catch (err) {
        setLiveError(err instanceof Error ? err.message : 'Unable to reach Analytics Service');
        setLiveStale(true);
      }
    }

    if (connection.proxyMgmtKey && accessMode !== 'analytics_only') {
      try {
        const caps = await mgmtAdapter.detectCapabilities();
        setMgmtCaps(caps);
      } catch {
        setMgmtCaps(null);
      }
    }
    setLiveLoading(false);
  }, [dataMode, accessMode, dateRange, providerId, subscriptionId, harnessId, allocationMethod, analyticsClient, mgmtAdapter, connection.proxyMgmtKey]);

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
            accessMode?: Exclude<AccessMode, 'demo'>;
            initialCaps?: ManagementCapabilities | null;
            initialHealth?: AnalyticsHealthResponse | null;
          }
    ) => {
      const rememberUrls = typeof options === 'boolean' ? options : (options?.rememberUrls ?? true);
      const nextAccess: Exclude<AccessMode, 'demo'> =
        typeof options === 'object' && options?.accessMode ? options.accessMode : 'full';
      setConnection(nextConn, rememberUrls);
      setDataMode('live');
      setAccessMode(nextAccess);
      if (typeof options === 'object' && options?.initialCaps !== undefined) {
        setMgmtCaps(options.initialCaps);
      }
      if (typeof options === 'object' && options?.initialHealth !== undefined) {
        setLiveHealth(options.initialHealth);
      }
      setAuthenticated(true);
      setRoute(nextAccess === 'management_only' ? 'providers' : 'overview');
      if (typeof window !== 'undefined') {
        window.sessionStorage.setItem('cpa_console_authed', '1');
        window.sessionStorage.setItem('cpa_console_mode', 'live');
        window.sessionStorage.setItem('cpa_console_access_mode', nextAccess);
      }
    },
    [setConnection, setDataMode, setAccessMode]
  );

  const enterSyntheticPreview = useCallback(() => {
    setDataMode('synthetic');
    setAccessMode('demo');
    setAuthenticated(true);
    setRoute('overview');
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('cpa_console_authed', '1');
      window.sessionStorage.setItem('cpa_console_mode', 'synthetic');
      window.sessionStorage.setItem('cpa_console_access_mode', 'demo');
    }
  }, [setDataMode, setAccessMode]);

  const signOut = useCallback(() => {
    setAuthenticated(false);
    setMgmtCaps(null);
    setLiveSummary(null);
    setLiveHealth(null);
    setLiveRequests([]);
    setLiveSSEEvents([]);
    setLiveError(null);
    setLiveStale(false);
    setConnectionState((prev) => ({ ...prev, proxyMgmtKey: '', analyticsToken: '' }));
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('cpa_console_authed');
      window.sessionStorage.removeItem('cpa_console_mode');
      window.sessionStorage.removeItem('cpa_console_access_mode');
      window.sessionStorage.removeItem('cpa_mgmt_key');
      window.sessionStorage.removeItem('cpa_analytics_tok');
    }
  }, []);

  const exitDemo = signOut;

  const openSubscription = useCallback((id: string) => {
    setSelectedSubscriptionId(id);
    setRoute('subscription-detail');
  }, []);

  const openHarness = useCallback((id: string) => {
    setSelectedHarnessId(id);
    setRoute('harness-detail');
  }, []);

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
    theme,
    setTheme,
    overviewLens,
    setOverviewLens,
    dataMode,
    setDataMode,
    accessMode,
    setAccessMode,
    isReturningServer: initialConnBundle.isReturningServer,
    hasConfiguredServer: initialConnBundle.hasConfiguredServer,
    discoverySource: initialConnBundle.source,
    authenticated,
    signInLive,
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
    allocationMethod,
    setAllocationMethod,
    globalSearch,
    setGlobalSearch,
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
