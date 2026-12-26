import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  Provider,
  Select,
  Text,
} from '@gravity-ui/uikit';
import { AsideHeader, type MenuItem } from '@gravity-ui/navigation';
import {
  ChartAreaStacked,
  ChartColumn,
  CircleDollar,
  Cpu,
  CreditCard,
  FileText,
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
} from '@gravity-ui/icons';
import type { AllocationMethod, DateRangePreset } from '@cliproxy-finops/synthetic-data';
import { StateNotice } from '@cliproxy-finops/ui';
import {
  ConsoleProvider,
  isRouteAllowedForAccessMode,
  useConsole,
  type ConsoleRoute,
} from './state/consoleStore';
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
  ConfigEditorScreen,
  CredentialsScreen,
  LogsDiagnosticsScreen,
  PluginsScreen,
  PricingConfigScreen,
  ProvidersScreen,
  SettingsScreen,
} from './screens/ManagementScreens';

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
    allocationMethod,
    setAllocationMethod,
    syntheticCatalog,
    syntheticSubscriptions,
    liveSubscriptions,
    liveSummary,
    liveStale,
    liveError,
    liveLastUpdatedAt,
    refreshLive,
  } = useConsole();

  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false
  );

  // Auto-collapse AsideHeader to compact icon rail on narrow/mobile viewports so content never gets squeezed
  useEffect(() => {
    const onResize = () => {
      setCompact(window.innerWidth <= 900);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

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

  const menuItems: MenuItem[] = [
    ...(hasAnalytics
      ? [
          { id: 'overview', title: 'Overview', icon: Pulse, current: route === 'overview', onItemClick: () => setRoute('overview') },
          { id: 'live', title: 'Live Activity', icon: ChartAreaStacked, current: route === 'live', onItemClick: () => setRoute('live') },
          { id: 'div-finops', type: 'divider' as const, title: '' },
          { id: 'subscriptions', title: 'Subscriptions', icon: CreditCard, current: route === 'subscriptions' || route === 'subscription-detail', onItemClick: () => setRoute('subscriptions') },
          { id: 'harnesses', title: 'Harnesses & Projects', icon: Terminal, current: route === 'harnesses' || route === 'harness-detail', onItemClick: () => setRoute('harnesses') },
          { id: 'financial', title: 'Financial Analytics', icon: CircleDollar, current: route === 'financial', onItemClick: () => setRoute('financial') },
          { id: 'tokens', title: 'Token Analytics', icon: ChartColumn, current: route === 'tokens', onItemClick: () => setRoute('tokens') },
          { id: 'models', title: 'Model Comparison', icon: Cpu, current: route === 'models', onItemClick: () => setRoute('models') },
          { id: 'requests', title: 'Request Explorer', icon: Magnifier, current: route === 'requests', onItemClick: () => setRoute('requests') },
          { id: 'div-mgmt', type: 'divider' as const, title: '' },
        ]
      : []),
    ...(hasManagement
      ? [{ id: 'providers', title: 'Providers & Routing', icon: Server, current: route === 'providers', onItemClick: () => setRoute('providers') }]
      : []),
    { id: 'credentials', title: 'Credentials & Keys', icon: Key, current: route === 'credentials', onItemClick: () => setRoute('credentials') },
    ...(hasManagement
      ? [{ id: 'plugins', title: 'Plugins & Collector', icon: Puzzle, current: route === 'plugins', onItemClick: () => setRoute('plugins') }]
      : []),
    ...(hasAnalytics
      ? [{ id: 'pricing', title: 'Pricing Catalogue', icon: TagDollar, current: route === 'pricing', onItemClick: () => setRoute('pricing') }]
      : []),
    ...(hasManagement
      ? [
          { id: 'config', title: 'Config YAML', icon: FileText, current: route === 'config', onItemClick: () => setRoute('config') },
          { id: 'logs', title: 'Logs & Diagnostics', icon: ListUl, current: route === 'logs', onItemClick: () => setRoute('logs') },
        ]
      : []),
    { id: 'settings', title: 'Settings & Backup', icon: Gear, current: route === 'settings', onItemClick: () => setRoute('settings') },
  ];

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
      case 'providers':
        return <ProvidersScreen />;
      case 'credentials':
        return <CredentialsScreen />;
      case 'plugins':
        return <PluginsScreen />;
      case 'pricing':
        return <PricingConfigScreen />;
      case 'config':
        return <ConfigEditorScreen />;
      case 'logs':
        return <LogsDiagnosticsScreen />;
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

  return (
    <Provider theme={theme}>
      <AsideHeader
        compact={compact}
        onChangeCompact={setCompact}
        menuDensity="compact"
        logo={{
          text: 'CLIProxyAPI FinOps',
          icon: Pulse,
          onClick: () => setRoute(hasAnalytics ? 'overview' : 'providers'),
        }}
        menuItems={menuItems}
        renderContent={() => (
          <div className="cpa-shell">
            <header className="cpa-topbar">
              {hasAnalytics ? (
                <Flex alignItems="center" gap="spacing-2" wrap="wrap" className="cpa-topbar-filters">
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
                  <Select
                    size="s"
                    value={[providerId]}
                    onUpdate={(v) => setProviderId(v[0] ?? 'all')}
                    options={[
                      { value: 'all', content: 'All Providers' },
                      ...(dataMode === 'live' && liveSummary
                        ? Array.from(
                            new Set([
                              ...(liveSummary.providers ?? []).map((p) => p.provider_id),
                              ...liveSummary.models.map((m) => m.provider_id),
                              ...liveSummary.subscriptions.map((s) => s.provider_id),
                            ])
                          ).map((pid) => ({
                            value: pid,
                            content: pid,
                          }))
                        : syntheticCatalog.providers.map((p) => ({ value: p.id, content: p.displayName }))),
                    ]}
                  />
                  <Select
                    size="s"
                    value={[subscriptionId]}
                    onUpdate={(v) => setSubscriptionId(v[0] ?? 'all')}
                    options={[
                      { value: 'all', content: 'All Subscriptions' },
                      ...(dataMode === 'live'
                        ? liveSubscriptions.map((s) => ({ value: s.id, content: s.name }))
                        : syntheticSubscriptions.map((s) => ({ value: s.id, content: s.name }))),
                    ]}
                  />
                  <Select
                    size="s"
                    value={[harnessId]}
                    onUpdate={(v) => setHarnessId(v[0] ?? 'all')}
                    options={[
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
                    ]}
                  />
                  <Select
                    size="s"
                    value={[allocationMethod]}
                    onUpdate={(v) => setAllocationMethod((v[0] ?? 'subscription_default') as AllocationMethod | 'subscription_default')}
                    options={[
                      { value: 'subscription_default', content: 'Alloc: API-Equiv (Default)' },
                      { value: 'tokens', content: 'Alloc: Tokens' },
                      { value: 'requests', content: 'Alloc: Requests' },
                    ]}
                  />
                </Flex>
              ) : (
                <Text variant="caption-2" color="secondary">
                  Proxy management active · Connect analytics in Settings for usage &amp; FinOps
                </Text>
              )}

              <Flex alignItems="center" gap="spacing-2" wrap="wrap" className="cpa-topbar-actions">
                {accessMode === 'demo' ? (
                  <>
                    <Label theme="warning" size="s">Demo mode</Label>
                    <Button view="outlined" size="s" onClick={exitDemo}>
                      Exit demo
                    </Button>
                  </>
                ) : (
                  <Label
                    theme={accessMode === 'full' ? 'success' : 'info'}
                    size="s"
                  >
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
                  <Text variant="caption-2">{theme === 'dark' ? 'Light' : 'Dark'}</Text>
                </Button>
                {accessMode !== 'demo' && (
                  <Button
                    view="flat"
                    size="s"
                    onClick={signOut}
                    aria-label="Sign out"
                  >
                    <Icon data={Lock} size={15} />
                    <Text variant="caption-2">Sign Out</Text>
                  </Button>
                )}
              </Flex>
            </header>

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
                <div style={{ marginBottom: 12 }}>
                  <Alert
                    theme="warning"
                    title="Stale Telemetry Warning — Latest Refresh Failed"
                    message={`Showing last successful snapshot from ${liveLastUpdatedAt ? new Date(liveLastUpdatedAt).toLocaleTimeString() : 'earlier'}. Error: ${liveError ?? 'Analytics service unreachable'}.`}
                    actions={<Alert.Action onClick={() => void refreshLive()}>Retry Refresh</Alert.Action>}
                  />
                </div>
              )}
              <div key={route === 'settings' ? 'settings' : connectionVersion}>
                {renderScreen(route)}
              </div>
            </main>
          </div>
        )}
      />
    </Provider>
  );
};

export const App: React.FC = () => (
  <ConsoleProvider>
    <ConsoleShell />
  </ConsoleProvider>
);

export default App;
