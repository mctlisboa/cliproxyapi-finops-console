import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  Provider,
  Select,
  Text,
} from '@gravity-ui/uikit';
import { AsideHeader, type MenuItem } from '@gravity-ui/navigation';
import {
  Bars,
  BranchesRight,
  ChartAreaStacked,
  ChartColumn,
  CircleDollar,
  CircleInfo,
  Clock,
  Cpu,
  CreditCard,
  FileText,
  Funnel,
  Gear,
  Key,
  ListUl,
  Lock,
  Magnifier,
  Moon,
  Pulse,
  Puzzle,
  Server,
  Sun,
  TagDollar,
  Terminal,
  Xmark,
} from '@gravity-ui/icons';
import type { DateRangePreset } from '@cliproxy-finops/synthetic-data';
import { StateNotice } from '@cliproxy-finops/ui';
import {
  ConsoleProvider,
  isRouteAllowedForAccessMode,
  useConsole,
  type ConsoleRoute,
} from './state/consoleStore';
import { formatFriendlyHost } from './state/connectionDiscovery';
import { SignInScreen } from './screens/SignInScreen';
import { OverviewScreen } from './screens/OverviewScreen';
import {
  HarnessDetailScreen,
  HarnessesScreen,
  LiveActivityScreen,
  SubscriptionDetailScreen,
  SubscriptionsScreen,
} from './screens/TelemetryScreens';
import {
  FinancialAnalyticsScreen,
  ModelComparisonScreen,
  RequestExplorerScreen,
  TokenAnalyticsScreen,
} from './screens/AnalyticsScreens';
import {
  ClientApiKeysScreen,
  ConfigEditorScreen,
  CredentialsScreen,
  LogsDiagnosticsScreen,
  OAuthExcludedModelsScreen,
  OAuthModelAliasScreen,
  OAuthOnboardingScreen,
  PricingConfigScreen,
  ProvidersScreen,
  SettingsScreen,
  SystemScreen,
} from './screens/ManagementScreens';
import { QuotasScreen } from './screens/QuotasScreen';
import { RoutingScreen } from './screens/RoutingScreen';
import { PluginsScreen } from './screens/PluginsScreen';

const ConsoleShell: React.FC = () => {
  const {
    route,
    setRoute,
    theme,
    setTheme,
    dataMode,
    accessMode,
    analyticsDiscoveryPending,
    backgroundAnalyticsError,
    connection,
    connectionVersion,
    authenticated,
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
    resetFilters,
    syntheticCatalog,
    syntheticSubscriptions,
    liveSubscriptions,
    liveSummary,
    liveStale,
    liveError,
    liveLastUpdatedAt,
    refreshLive,
  } = useConsole();

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 960 : false
  );
  // The desktop and mobile shells remount their children at the phone breakpoint.
  const [quotaView, setQuotaView] = useState('timeline');
  useEffect(() => {
    if (route !== 'quota' || !authenticated) setQuotaView('timeline');
  }, [route, authenticated]);

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);

  const isPhone = viewportWidth <= 640;

  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      setViewportWidth(w);
      setCompact(w <= 960);
      if (w > 640) setMobileNavOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileNavOpen(false);
        window.requestAnimationFrame(() => menuBtnRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileNavOpen]);

  const hasAnalytics = accessMode === 'full' || accessMode === 'analytics_only' || accessMode === 'demo';
  const hasManagement = accessMode === 'full' || accessMode === 'management_only' || accessMode === 'demo';

  // Keyboard shortcut: press '/' to jump to Request Explorer search (when analytics is active)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        hasAnalytics &&
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        setRoute('requests');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setRoute, hasAnalytics]);

  const navigateTo = (next: ConsoleRoute) => {
    setRoute(next);
    setMobileNavOpen(false);
  };

  const menuItems: MenuItem[] = [
    { id: 'overview', title: 'Overview', icon: Pulse, current: route === 'overview', onItemClick: () => navigateTo('overview') },
    ...(hasAnalytics
      ? [
          { id: 'live', title: 'Live Activity', icon: ChartAreaStacked, current: route === 'live', onItemClick: () => navigateTo('live') },
        ]
      : []),
    { id: 'quota', title: 'Quotas', icon: Clock, current: route === 'quota', onItemClick: () => navigateTo('quota') },
    ...(hasAnalytics
      ? [
          { id: 'div-finops', type: 'divider' as const, title: '' },
          { id: 'subscriptions', title: 'Subscriptions', icon: CreditCard, current: route === 'subscriptions' || route === 'subscription-detail', onItemClick: () => navigateTo('subscriptions') },
          { id: 'harnesses', title: 'Harnesses & Projects', icon: Terminal, current: route === 'harnesses' || route === 'harness-detail', onItemClick: () => navigateTo('harnesses') },
          { id: 'financial', title: 'Financial Analytics', icon: CircleDollar, current: route === 'financial', onItemClick: () => navigateTo('financial') },
          { id: 'tokens', title: 'Token Analytics', icon: ChartColumn, current: route === 'tokens', onItemClick: () => navigateTo('tokens') },
          { id: 'models', title: 'Model Comparison', icon: Cpu, current: route === 'models', onItemClick: () => navigateTo('models') },
          { id: 'requests', title: 'Request Explorer', icon: Magnifier, current: route === 'requests', onItemClick: () => navigateTo('requests') },
          { id: 'div-mgmt', type: 'divider' as const, title: '' },
        ]
      : []),
    ...(hasManagement
      ? [
          { id: 'routing', title: 'Routing', icon: BranchesRight, current: route === 'routing', onItemClick: () => navigateTo('routing') },
          { id: 'providers', title: 'Providers', icon: Server, current: route === 'providers' || route === 'quick-start', onItemClick: () => navigateTo('providers') },
        ]
      : []),
    { id: 'credentials', title: 'Credentials & OAuth', icon: Key, current: route === 'credentials' || route === 'oauth' || route === 'oauth-excluded' || route === 'oauth-model-alias', onItemClick: () => navigateTo('credentials') },
    ...(hasManagement
      ? [
          { id: 'api-keys', title: 'Client API Keys', icon: Lock, current: route === 'api-keys', onItemClick: () => navigateTo('api-keys') },
          { id: 'plugins', title: 'Plugins & Store', icon: Puzzle, current: route === 'plugins', onItemClick: () => navigateTo('plugins') },
        ]
      : []),
    ...(hasAnalytics
      ? [{ id: 'pricing', title: 'Pricing Catalogue', icon: TagDollar, current: route === 'pricing', onItemClick: () => navigateTo('pricing') }]
      : []),
    ...(hasManagement
      ? [
          { id: 'config', title: 'Config & YAML', icon: FileText, current: route === 'config', onItemClick: () => navigateTo('config') },
          { id: 'logs', title: 'Logs & Diagnostics', icon: ListUl, current: route === 'logs', onItemClick: () => navigateTo('logs') },
          { id: 'system', title: 'System & Models', icon: CircleInfo, current: route === 'system', onItemClick: () => navigateTo('system') },
        ]
      : []),
    { id: 'settings', title: 'Settings & Backup', icon: Gear, current: route === 'settings', onItemClick: () => navigateTo('settings') },
  ];

  const providerOptions = useMemo(
    () => [
      { value: 'all', content: 'All Providers' },
      ...(dataMode === 'live' && liveSummary
        ? Array.from(
            new Set([
              ...(liveSummary.providers ?? []).map((p) => p.provider_id),
              ...liveSummary.models.map((m) => m.provider_id),
              ...liveSummary.subscriptions.map((s) => s.provider_id),
            ])
          ).map((pid) => ({ value: pid, content: pid }))
        : syntheticCatalog.providers.map((p) => ({ value: p.id, content: p.displayName }))),
    ],
    [dataMode, liveSummary, syntheticCatalog.providers]
  );

  const subscriptionOptions = useMemo(
    () => [
      { value: 'all', content: 'All Subscriptions' },
      ...(dataMode === 'live'
        ? liveSubscriptions.map((s) => ({ value: s.id, content: s.name }))
        : syntheticSubscriptions.map((s) => ({ value: s.id, content: s.name }))),
    ],
    [dataMode, liveSubscriptions, syntheticSubscriptions]
  );

  const harnessOptions = useMemo(
    () => [
      { value: 'all', content: 'All Harnesses' },
      ...(dataMode === 'live' && liveSummary
        ? Array.from(
            new Set([
              'claude-code',
              'codex-cli',
              'opencode',
              'cursor',
              'gemini-cli',
              'custom-agent',
              ...liveSummary.harnesses.map((h) => h.harness_id),
            ])
          ).map((hid) => ({ value: hid, content: hid }))
        : syntheticCatalog.harnesses.map((h) => ({ value: h.id, content: h.displayName }))),
    ],
    [dataMode, liveSummary, syntheticCatalog.harnesses]
  );

  const projectOptions = useMemo(
    () => [
      { value: 'all', content: 'All Projects' },
      ...(dataMode === 'live' && liveSummary
        ? Array.from(new Set((liveSummary.projects ?? []).map((p) => p.project_id))).map((pid) => ({
            value: pid,
            content: pid,
          }))
        : Array.from(new Set(syntheticCatalog.identities.map((c) => c.projectId))).map((pid) => ({
            value: pid,
            content: pid,
          }))),
    ],
    [dataMode, liveSummary, syntheticCatalog.identities]
  );

  const activeFilterChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; clear: () => void }> = [];
    if (providerId !== 'all') {
      const opt = providerOptions.find((o) => o.value === providerId);
      chips.push({ key: 'provider', label: `Provider: ${opt?.content ?? providerId}`, clear: () => setProviderId('all') });
    }
    if (subscriptionId !== 'all') {
      const opt = subscriptionOptions.find((o) => o.value === subscriptionId);
      chips.push({ key: 'subscription', label: `Seat: ${opt?.content ?? subscriptionId}`, clear: () => setSubscriptionId('all') });
    }
    if (harnessId !== 'all') {
      const opt = harnessOptions.find((o) => o.value === harnessId);
      chips.push({ key: 'harness', label: `Harness: ${opt?.content ?? harnessId}`, clear: () => setHarnessId('all') });
    }
    if (projectId !== 'all') {
      const opt = projectOptions.find((o) => o.value === projectId);
      chips.push({ key: 'project', label: `Project: ${opt?.content ?? projectId}`, clear: () => setProjectId('all') });
    }
    return chips;
  }, [
    providerId,
    subscriptionId,
    harnessId,
    projectId,
    providerOptions,
    subscriptionOptions,
    harnessOptions,
    projectOptions,
    setProviderId,
    setSubscriptionId,
    setHarnessId,
    setProjectId,
  ]);

  const friendlyServer = useMemo(() => {
    if (accessMode === 'demo') return 'Demo preview';
    return formatFriendlyHost(connection.proxyBaseUrl || connection.analyticsBaseUrl, connection.serverName);
  }, [accessMode, connection.serverName, connection.proxyBaseUrl, connection.analyticsBaseUrl]);

  const renderScreen = (r: ConsoleRoute) => {
    if (!isRouteAllowedForAccessMode(r, accessMode)) {
      return (
        <StateNotice
          kind="permission_denied"
          title="Unavailable in Current Access Mode"
          description={
            accessMode === 'management_only'
              ? 'This analytics view requires an active Analytics Service connection. Connect analytics in Settings to unlock full access.'
              : 'This management view requires a CLIProxyAPI management key. Add it in Settings to unlock full access.'
          }
          actionLabel="Open Connection Settings"
          onAction={() => setRoute('settings')}
        />
      );
    }
    switch (r) {
      case 'overview':
        return <OverviewScreen />;
      case 'live':
        return <LiveActivityScreen />;
      case 'quota':
        return <QuotasScreen view={quotaView} onViewChange={setQuotaView} />;
      case 'subscriptions':
        return <SubscriptionsScreen />;
      case 'subscription-detail':
        return <SubscriptionDetailScreen />;
      case 'harnesses':
        return <HarnessesScreen />;
      case 'harness-detail':
        return <HarnessDetailScreen />;
      case 'financial':
        return <FinancialAnalyticsScreen />;
      case 'tokens':
        return <TokenAnalyticsScreen />;
      case 'models':
        return <ModelComparisonScreen />;
      case 'requests':
        return <RequestExplorerScreen />;
      case 'routing':
        return <RoutingScreen />;
      case 'providers':
        return <ProvidersScreen />;
      case 'quick-start':
        return <ProvidersScreen initialQuickStart />;
      case 'credentials':
        return <CredentialsScreen />;
      case 'oauth':
        return <OAuthOnboardingScreen />;
      case 'oauth-excluded':
        return <OAuthExcludedModelsScreen />;
      case 'oauth-model-alias':
        return <OAuthModelAliasScreen />;
      case 'api-keys':
        return <ClientApiKeysScreen />;
      case 'plugins':
        return <PluginsScreen />;
      case 'pricing':
        return <PricingConfigScreen />;
      case 'config':
        return <ConfigEditorScreen />;
      case 'logs':
        return <LogsDiagnosticsScreen />;
      case 'system':
        return <SystemScreen />;
      case 'settings':
        return <SettingsScreen />;
    }
  };

  if (!authenticated) {
    return (
      <Provider theme={theme}>
        <SignInScreen />
      </Provider>
    );
  }

  const shellContent = (
    <div className="cpa-shell">
      <header className="cpa-topbar">
        <Flex alignItems="center" gap="spacing-2" wrap="wrap" className="cpa-topbar-filters">
          {isPhone && (
            <Button
              ref={menuBtnRef}
              view="outlined"
              size="s"
              aria-label="Open navigation menu"
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Icon data={Bars} size={16} />
            </Button>
          )}
          <Label size="s" theme={accessMode === 'demo' ? 'warning' : 'normal'}>
            {friendlyServer}
          </Label>
          {hasAnalytics && (
            <>
              <Select
                size="s"
                value={[dateRange]}
                onUpdate={(v) => setDateRange((v[0] ?? '30d') as DateRangePreset)}
                options={[
                  { value: '7d', content: 'Last 7d' },
                  { value: '14d', content: 'Last 14d' },
                  { value: '30d', content: 'Last 30d' },
                  { value: '60d', content: 'Last 60d' },
                  { value: '90d', content: 'Last 90d' },
                ]}
              />
              {!isPhone ? (
                <>
                  <Select
                    size="s"
                    value={[providerId]}
                    onUpdate={(v) => setProviderId(v[0] ?? 'all')}
                    options={providerOptions}
                  />
                  <Select
                    size="s"
                    value={[subscriptionId]}
                    onUpdate={(v) => setSubscriptionId(v[0] ?? 'all')}
                    options={subscriptionOptions}
                  />
                  <Select
                    size="s"
                    value={[harnessId]}
                    onUpdate={(v) => setHarnessId(v[0] ?? 'all')}
                    options={harnessOptions}
                  />
                  <Select
                    size="s"
                    value={[projectId]}
                    onUpdate={(v) => setProjectId(v[0] ?? 'all')}
                    options={projectOptions}
                  />
                </>
              ) : (
                <Button
                  view="outlined"
                  size="s"
                  onClick={() => setFilterSheetOpen(true)}
                  aria-label="Open filters"
                >
                  <Icon data={Funnel} size={14} />
                  Filters{activeFilterChips.length > 0 ? ` (${activeFilterChips.length})` : ''}
                </Button>
              )}
            </>
          )}
        </Flex>

        <Flex alignItems="center" gap="spacing-2" wrap="wrap" className="cpa-topbar-actions">
          {accessMode === 'demo' ? (
            <>
              <Label theme="warning" size="s">Demo mode</Label>
              <Button view="outlined" size="s" onClick={exitDemo}>
                Exit demo
              </Button>
            </>
          ) : (
            <Label theme={accessMode === 'full' ? 'success' : 'info'} size="s">
              {accessMode === 'full'
                ? 'Full access'
                : accessMode === 'management_only'
                ? 'Management only'
                : 'Analytics only'}
            </Label>
          )}
          <Button
            view="flat"
            size="s"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            aria-label="Toggle theme"
          >
            <Icon data={theme === 'dark' ? Sun : Moon} size={15} />
            {!isPhone && <Text variant="caption-2">{theme === 'dark' ? 'Light' : 'Dark'}</Text>}
          </Button>
          {accessMode !== 'demo' && (
            <Button view="flat" size="s" onClick={signOut} aria-label="Sign out">
              <Icon data={Lock} size={15} />
              {!isPhone && <Text variant="caption-2">Sign Out</Text>}
            </Button>
          )}
        </Flex>
      </header>

      {/* Removable active filter chips strip */}
      {hasAnalytics && activeFilterChips.length > 0 && (
        <div className="cpa-filter-chips-bar" role="region" aria-label="Active filters">
          <Flex alignItems="center" gap="spacing-1" wrap="wrap">
            {activeFilterChips.map((chip) => (
              <Label
                key={chip.key}
                size="s"
                theme="info"
                type="close"
                onCloseClick={chip.clear}
              >
                {chip.label}
              </Label>
            ))}
            {activeFilterChips.length > 1 && (
              <Button view="flat" size="xs" onClick={resetFilters}>
                Clear all
              </Button>
            )}
          </Flex>
        </div>
      )}

      <main className="cpa-content">
        {accessMode === 'management_only' && (
          <Alert
            theme={backgroundAnalyticsError ? 'warning' : 'info'}
            layout="horizontal"
            title={
              backgroundAnalyticsError
                ? 'Analytics authentication failed'
                : 'Connected in management-only mode'
            }
            message={
              backgroundAnalyticsError
                ? `${backgroundAnalyticsError} Update the analytics API token in Settings to enable full access.`
                : analyticsDiscoveryPending
                ? 'CLIProxyAPI management is active. Checking your analytics service in the background — full access will activate automatically once it connects.'
                : 'CLIProxyAPI management is active. To enable usage history, subscription tracking, and cost allocation, connect an Analytics Service in Settings.'
            }
            actions={
              <Alert.Action onClick={() => setRoute('settings')}>
                Configure analytics
              </Alert.Action>
            }
          />
        )}
        {accessMode === 'analytics_only' && (
          <Alert
            theme="info"
            layout="horizontal"
            title="Connected in analytics-only mode"
            message="Usage telemetry and FinOps reports are active. Add your CLIProxyAPI management key in Settings to enable proxy management without signing out."
            actions={
              <Alert.Action onClick={() => setRoute('settings')}>
                Configure proxy
              </Alert.Action>
            }
          />
        )}
        {dataMode === 'live' && accessMode !== 'management_only' && liveStale && liveSummary && (
          <Alert
            theme="warning"
            title="Stale Telemetry Warning — Latest Refresh Failed"
            message={`Showing last successful snapshot from ${liveLastUpdatedAt ? new Date(liveLastUpdatedAt).toLocaleTimeString() : 'earlier'}. Error: ${liveError ?? 'Analytics service unreachable'}.`}
            actions={<Alert.Action onClick={() => void refreshLive()}>Retry Refresh</Alert.Action>}
          />
        )}
        <div key={route === 'settings' ? 'settings' : connectionVersion}>
          {renderScreen(route)}
        </div>
      </main>

      {/* Mobile Filter Sheet */}
      <Dialog open={filterSheetOpen} onOpenChange={(open) => !open && setFilterSheetOpen(false)}>
        <Dialog.Header caption="Filter Scope" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" style={{ minWidth: 260 }}>
            <Select label="Provider" value={[providerId]} onUpdate={(v) => setProviderId(v[0] ?? 'all')} options={providerOptions} />
            <Select label="Subscription" value={[subscriptionId]} onUpdate={(v) => setSubscriptionId(v[0] ?? 'all')} options={subscriptionOptions} />
            <Select label="Harness" value={[harnessId]} onUpdate={(v) => setHarnessId(v[0] ?? 'all')} options={harnessOptions} />
            <Select label="Project" value={[projectId]} onUpdate={(v) => setProjectId(v[0] ?? 'all')} options={projectOptions} />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => {
            resetFilters();
            setFilterSheetOpen(false);
          }}
          onClickButtonApply={() => setFilterSheetOpen(false)}
          textButtonCancel="Reset All"
          textButtonApply="Done"
        />
      </Dialog>

      {/* Mobile Navigation Drawer (replaces permanent icon rail on phones <= 640px) */}
      {isPhone && mobileNavOpen && (
        <div
          className="cpa-mobile-nav-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onClick={() => {
            setMobileNavOpen(false);
            window.requestAnimationFrame(() => menuBtnRef.current?.focus());
          }}
        >
          <nav className="cpa-mobile-nav-drawer" onClick={(e) => e.stopPropagation()}>
            <Flex alignItems="center" justifyContent="space-between" className="cpa-mobile-nav-header">
              <Flex alignItems="center" gap="spacing-2">
                <span className="cpa-auth-mark">
                  <Icon data={Pulse} size={14} />
                </span>
                <Text variant="subheader-2">CLIProxyAPI FinOps</Text>
              </Flex>
              <Button
                view="flat"
                size="s"
                aria-label="Close navigation menu"
                onClick={() => {
                  setMobileNavOpen(false);
                  window.requestAnimationFrame(() => menuBtnRef.current?.focus());
                }}
              >
                <Icon data={Xmark} size={16} />
              </Button>
            </Flex>
            <div className="cpa-mobile-nav-list">
              {menuItems.map((item) => {
                if (item.type === 'divider') {
                  return <div key={item.id} className="cpa-mobile-nav-divider" />;
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`cpa-mobile-nav-item ${item.current ? 'cpa-mobile-nav-item-active' : ''}`}
                    onClick={() => item.onItemClick?.(item, false, {} as React.MouseEvent<HTMLElement>)}
                  >
                    {item.icon && <Icon data={item.icon} size={16} />}
                    <span>{item.title}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        </div>
      )}
    </div>
  );

  return (
    <Provider theme={theme}>
      {isPhone ? (
        shellContent
      ) : (
        <AsideHeader
          compact={compact}
          onChangeCompact={setCompact}
          menuDensity="compact"
          logo={{
            text: 'CLIProxyAPI FinOps',
            icon: Pulse,
            onClick: () => setRoute('overview'),
          }}
          menuItems={menuItems}
          renderContent={() => shellContent}
        />
      )}
    </Provider>
  );
};

export const App: React.FC = () => (
  <ConsoleProvider>
    <ConsoleShell />
  </ConsoleProvider>
);

export default App;
