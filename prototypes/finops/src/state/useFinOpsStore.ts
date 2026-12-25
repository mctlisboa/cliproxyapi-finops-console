import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ANCHOR_NOW_MS,
  BASE_COLLECTION_HEALTH,
  CLIENT_IDENTITIES,
  DAY_MS,
  INITIAL_PLUGINS,
  PRICING_SCHEDULES,
  PROVIDERS,
  SUBSCRIPTIONS,
  UPSTREAM_ACCOUNTS,
  computeAnalyticsSnapshot,
  createDefaultFilter,
  generateLiveTickEvent,
  getSyntheticEvents,
  presetToDays,
  repriceEvents,
  usdToMicros,
  type AllocationMethod,
  type ClientIdentity,
  type DateRangePreset,
  type FilterState,
  type PluginInfo,
  type PricingSchedule,
  type Provider,
  type Subscription,
  type UpstreamAccount,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';

export type FinOpsPillarId =
  | 'executive'
  | 'subscriptions'
  | 'harnesses'
  | 'models'
  | 'control';

export type FinOpsScreenId =
  | 'overview'
  | 'financial'
  | 'live'
  | 'subscriptions'
  | 'subscription-detail'
  | 'harnesses'
  | 'harness-detail'
  | 'requests'
  | 'tokens'
  | 'models'
  | 'providers'
  | 'credentials'
  | 'plugins'
  | 'pricing'
  | 'settings';

export function pillarForScreen(screen: FinOpsScreenId): FinOpsPillarId {
  switch (screen) {
    case 'overview':
    case 'financial':
    case 'live':
      return 'executive';
    case 'subscriptions':
    case 'subscription-detail':
      return 'subscriptions';
    case 'harnesses':
    case 'harness-detail':
    case 'requests':
      return 'harnesses';
    case 'tokens':
    case 'models':
      return 'models';
    default:
      return 'control';
  }
}

export interface FinSettingsState {
  panelRepo: string;
  autoUpdatePanel: boolean;
  managementApiMode: 'v8_auto' | 'v0_legacy';
  collectionMode: 'native_plugin' | 'queue_http' | 'queue_resp';
  retentionDaysRaw: number;
  retentionDaysRollup: number;
  currency: 'USD';
  timezone: 'UTC' | 'America/New_York' | 'Europe/London' | 'Asia/Tokyo';
  monthlyBudgetCapUsd: number;
  requestLogEnabled: boolean;
}

export function useFinOpsStore() {
  // Direction B defaults to crisp editorial Light theme (full Dark toggle supported)
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [screen, setScreen] = useState<FinOpsScreenId>('overview');
  const [selectedSubscriptionId, setSelectedSubscriptionId] = useState<string>(SUBSCRIPTIONS[0].id);
  const [selectedHarnessId, setSelectedHarnessId] = useState<string>('claude-code');
  const [selectedRequest, setSelectedRequest] = useState<UsageEvent | null>(null);

  const [filter, setFilter] = useState<FilterState>(() => createDefaultFilter('30d'));
  const [pricingSchedules, setPricingSchedules] = useState<PricingSchedule[]>(PRICING_SCHEDULES);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>(SUBSCRIPTIONS);
  const [providers, setProviders] = useState<Provider[]>(PROVIDERS);
  const [accounts, setAccounts] = useState<UpstreamAccount[]>(UPSTREAM_ACCOUNTS);
  const [clientIdentities, setClientIdentities] = useState<ClientIdentity[]>(CLIENT_IDENTITIES);
  const [plugins, setPlugins] = useState<PluginInfo[]>(INITIAL_PLUGINS);
  const [settings, setSettings] = useState<FinSettingsState>({
    panelRepo: 'https://github.com/org/cliproxyapi-finops-console',
    autoUpdatePanel: true,
    managementApiMode: 'v8_auto',
    collectionMode: 'native_plugin',
    retentionDaysRaw: 180,
    retentionDaysRollup: 730,
    currency: 'USD',
    timezone: 'UTC',
    monthlyBudgetCapUsd: 1350,
    requestLogEnabled: false,
  });

  const [liveEnabled, setLiveEnabled] = useState<boolean>(true);
  const [liveTick, setLiveTick] = useState<number>(0);
  const [liveEvents, setLiveEvents] = useState<UsageEvent[]>([]);

  const baseEvents = useMemo(
    () => repriceEvents(getSyntheticEvents(PRICING_SCHEDULES), pricingSchedules),
    [pricingSchedules]
  );

  const allEvents = useMemo(() => {
    if (liveEvents.length === 0) return baseEvents;
    return [...baseEvents, ...repriceEvents(liveEvents, pricingSchedules)];
  }, [baseEvents, liveEvents, pricingSchedules]);

  useEffect(() => {
    if (!liveEnabled) return;
    const timer = window.setInterval(() => {
      setLiveTick((prev) => {
        const next = prev + 1;
        const ts = ANCHOR_NOW_MS + next * 2500;
        const ev = generateLiveTickEvent(next, ts, pricingSchedules);
        setLiveEvents((curr) => [...curr.slice(-79), ev]);
        return next;
      });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [liveEnabled, pricingSchedules]);

  const effectiveFilter = useMemo<FilterState>(() => {
    if (filter.preset === 'custom') return filter;
    const endMs = ANCHOR_NOW_MS + liveTick * 2500;
    const days = presetToDays(filter.preset);
    return {
      ...filter,
      startMs: ANCHOR_NOW_MS - days * DAY_MS,
      endMs,
    };
  }, [filter, liveTick]);

  const snapshot = useMemo(
    () => computeAnalyticsSnapshot(allEvents, effectiveFilter, subscriptions),
    [allEvents, effectiveFilter, subscriptions]
  );

  // Sensitivity comparison across all 3 allocation methods for Financial Analytics!
  const allocationComparison = useMemo(() => {
    const methods: AllocationMethod[] = ['api_equivalent', 'tokens', 'requests'];
    const snapshots = Object.fromEntries(
      methods.map((m) => [
        m,
        computeAnalyticsSnapshot(
          allEvents,
          { ...effectiveFilter, allocationMethodOverride: m },
          subscriptions
        ),
      ])
    ) as Record<AllocationMethod, ReturnType<typeof computeAnalyticsSnapshot>>;
    return snapshots;
  }, [allEvents, effectiveFilter, subscriptions]);

  const collectionHealth = useMemo(() => {
    const obsPlugin = plugins.find((p) => p.id === 'finops-usage-observer');
    return {
      ...BASE_COLLECTION_HEALTH,
      collectionMode: settings.collectionMode,
      losslessGuarantee: settings.collectionMode === 'native_plugin',
      status: obsPlugin?.enabled ? ('healthy' as const) : ('degraded' as const),
      eventsAccepted24h: BASE_COLLECTION_HEALTH.eventsAccepted24h + liveEvents.length,
      bufferDepth: obsPlugin?.enabled ? 12 + (liveTick % 9) : 0,
      lastHeartbeatMs: ANCHOR_NOW_MS + liveTick * 2500,
      missingTokenEventsInWindow: snapshot.reconciliation.missingTokenRequestCount,
      unpricedEventsInWindow: snapshot.reconciliation.unpricedRequestCount,
      retentionDaysRaw: settings.retentionDaysRaw,
    };
  }, [plugins, settings, liveEvents.length, liveTick, snapshot.reconciliation]);

  const setDatePreset = useCallback((preset: DateRangePreset) => {
    const days = presetToDays(preset);
    setFilter((f) => ({
      ...f,
      preset,
      startMs: ANCHOR_NOW_MS - days * DAY_MS,
      endMs: ANCHOR_NOW_MS,
    }));
  }, []);

  const resetFilters = useCallback(() => {
    setFilter(createDefaultFilter('30d'));
  }, []);

  const openSubscriptionDetail = useCallback((subscriptionId: string) => {
    setSelectedSubscriptionId(subscriptionId);
    setScreen('subscription-detail');
  }, []);

  const openHarnessDetail = useCallback((harnessId: string) => {
    setSelectedHarnessId(harnessId);
    setScreen('harness-detail');
  }, []);

  const updateSubscriptionAllocationMethod = useCallback(
    (subscriptionId: string, method: AllocationMethod) => {
      setSubscriptions((prev) =>
        prev.map((s) => (s.id === subscriptionId ? { ...s, allocationMethod: method } : s))
      );
    },
    []
  );

  const updateSubscriptionFee = useCallback((subscriptionId: string, monthlyUsd: number) => {
    setSubscriptions((prev) =>
      prev.map((s) =>
        s.id === subscriptionId ? { ...s, monthlyFeeMicros: usdToMicros(monthlyUsd) } : s
      )
    );
  }, []);

  const resetAccountCooldown = useCallback((accountId: string) => {
    setAccounts((prev) =>
      prev.map((a) =>
        a.id === accountId ? { ...a, status: 'active', cooldownUntilMs: null } : a
      )
    );
  }, []);

  const toggleAccountStatus = useCallback((accountId: string) => {
    setAccounts((prev) =>
      prev.map((a) =>
        a.id === accountId
          ? { ...a, status: a.status === 'disabled' ? 'active' : 'disabled' }
          : a
      )
    );
  }, []);

  const updateProviderRouting = useCallback(
    (providerId: string, strategy: Provider['routingStrategy']) => {
      setProviders((prev) =>
        prev.map((p) => (p.id === providerId ? { ...p, routingStrategy: strategy } : p))
      );
    },
    []
  );

  const togglePluginEnabled = useCallback((pluginId: string) => {
    setPlugins((prev) =>
      prev.map((p) => (p.id === pluginId ? { ...p, enabled: !p.enabled } : p))
    );
  }, []);

  const installStorePlugin = useCallback((pluginId: string) => {
    setPlugins((prev) =>
      prev.map((p) => (p.id === pluginId ? { ...p, installed: true, enabled: true } : p))
    );
  }, []);

  const updatePluginConfig = useCallback(
    (pluginId: string, config: Record<string, string | number | boolean>) => {
      setPlugins((prev) =>
        prev.map((p) => (p.id === pluginId ? { ...p, config } : p))
      );
    },
    []
  );

  const upsertPricingSchedule = useCallback((schedule: PricingSchedule) => {
    setPricingSchedules((prev) => {
      const exists = prev.some((s) => s.id === schedule.id);
      if (exists) {
        return prev.map((s) => (s.id === schedule.id ? schedule : s));
      }
      return [...prev, schedule];
    });
  }, []);

  const addClientIdentity = useCallback((identity: ClientIdentity) => {
    setClientIdentities((prev) => [identity, ...prev]);
  }, []);

  const addKimiPreviewPricing = useCallback(() => {
    upsertPricingSchedule({
      id: 'ps-kimi-k2-5-custom',
      providerId: 'openrouter',
      modelId: 'kimi-k2.5-preview',
      serviceTier: 'standard',
      contextTierMinTokens: 0,
      currency: 'USD',
      inputMicrosPer1M: usdToMicros(0.6),
      outputMicrosPer1M: usdToMicros(2.4),
      cacheReadMicrosPer1M: usdToMicros(0.15),
      cacheWrite5mMicrosPer1M: usdToMicros(0.6),
      cacheWrite1hMicrosPer1M: usdToMicros(0.6),
      reasoningMicrosPer1M: usdToMicros(2.4),
      effectiveFromMs: Date.UTC(2026, 0, 1),
      effectiveToMs: null,
      pricingSource: 'custom_override',
      notes: 'Operator custom override added live in FinOps Pricing Catalog.',
    });
  }, [upsertPricingSchedule]);

  return {
    theme,
    setTheme,
    screen,
    setScreen,
    selectedSubscriptionId,
    openSubscriptionDetail,
    selectedHarnessId,
    openHarnessDetail,
    selectedRequest,
    setSelectedRequest,
    filter: effectiveFilter,
    setFilter,
    setDatePreset,
    resetFilters,
    snapshot,
    allocationComparison,
    allEvents,
    liveEvents,
    liveEnabled,
    setLiveEnabled,
    collectionHealth,
    subscriptions,
    updateSubscriptionAllocationMethod,
    updateSubscriptionFee,
    providers,
    updateProviderRouting,
    accounts,
    resetAccountCooldown,
    toggleAccountStatus,
    clientIdentities,
    addClientIdentity,
    plugins,
    togglePluginEnabled,
    installStorePlugin,
    updatePluginConfig,
    pricingSchedules,
    upsertPricingSchedule,
    addKimiPreviewPricing,
    settings,
    setSettings,
  };
}

export type FinOpsStore = ReturnType<typeof useFinOpsStore>;
