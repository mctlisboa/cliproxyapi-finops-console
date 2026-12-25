import React, { useEffect, useMemo, useState } from 'react';
import { AsideHeader, type MenuItem } from '@gravity-ui/navigation';
import { Button, Drawer, Flex, Icon, Provider, Text } from '@gravity-ui/uikit';
import {
  Bars,
  ChartAreaStacked,
  ChartColumn,
  ChartLine,
  CircleDollar,
  Cpu,
  CreditCard,
  Gear,
  Key,
  ListUl,
  PlugConnection,
  Pulse,
  Server,
  TagDollar,
  Terminal,
  Xmark,
} from '@gravity-ui/icons';
import { useOpsStore, type OpsScreenId } from './state/useOpsStore';
import { FilterStrip } from './components/FilterStrip';
import { RequestDetailDrawer } from './components/RequestDetailDrawer';
import { OverviewScreen } from './screens/OverviewScreen';
import { LiveActivityScreen } from './screens/LiveActivityScreen';
import {
  SubscriptionDetailScreen,
  SubscriptionsInventoryScreen,
} from './screens/SubscriptionsScreens';
import {
  HarnessDetailScreen,
  HarnessesInventoryScreen,
} from './screens/HarnessesScreens';
import {
  FinancialAnalyticsScreen,
  ModelComparisonScreen,
  TokenAnalyticsScreen,
} from './screens/AnalyticsScreens';
import { RequestExplorerScreen } from './screens/RequestExplorerScreen';
import {
  CredentialManagementScreen,
  GeneralSettingsScreen,
  PluginManagementScreen,
  PricingConfigScreen,
  ProviderManagementScreen,
} from './screens/ManagementScreens';

interface ScreenMeta {
  id: OpsScreenId;
  title: string;
  subtitle: string;
  navTitle: string;
  icon: typeof Pulse;
  inNav: boolean;
  group: 'Runtime' | 'Capacity & Analytics' | 'Control Plane';
}

const SCREENS: ScreenMeta[] = [
  {
    id: 'overview',
    title: 'Operations Command Center',
    subtitle: 'Direction A · Live proxy telemetry, quota pressure, routing health & fleet spend',
    navTitle: 'Overview',
    icon: ChartLine,
    inNav: true,
    group: 'Runtime',
  },
  {
    id: 'live',
    title: 'Live Traffic & Stream Monitor',
    subtitle: 'Real-time Usage Observer stream, in-flight concurrency, TTFT & HTTP 429 bursts',
    navTitle: 'Live Activity',
    icon: Pulse,
    inNav: true,
    group: 'Runtime',
  },
  {
    id: 'requests',
    title: 'Request Explorer',
    subtitle: 'Searchable forensic request metadata with zero prompt/secret persistence',
    navTitle: 'Request Explorer',
    icon: ListUl,
    inNav: true,
    group: 'Runtime',
  },
  {
    id: 'subscriptions',
    title: 'Subscriptions & Quota Pressure',
    subtitle: 'Rolling quota windows, account bindings, break-even & underutilization flags',
    navTitle: 'Subscriptions',
    icon: CreditCard,
    inNav: true,
    group: 'Capacity & Analytics',
  },
  {
    id: 'subscription-detail',
    title: 'Subscription Details',
    subtitle: 'Per-subscription quota windows, bound OAuth credentials & harness cost allocation',
    navTitle: 'Subscription Details',
    icon: CreditCard,
    inNav: false,
    group: 'Capacity & Analytics',
  },
  {
    id: 'harnesses',
    title: 'Harnesses, Projects & Agents',
    subtitle: 'Client API key attribution across Claude Code, Codex CLI, OpenCode, Cursor, Credvia & background agents',
    navTitle: 'Harnesses',
    icon: Terminal,
    inNav: true,
    group: 'Capacity & Analytics',
  },
  {
    id: 'harness-detail',
    title: 'Harness Details',
    subtitle: 'Dedicated harness consumption, allocated subscription spend & pseudonymous client keys',
    navTitle: 'Harness Details',
    icon: Terminal,
    inNav: false,
    group: 'Capacity & Analytics',
  },
  {
    id: 'models',
    title: 'Model Performance & Comparison',
    subtitle: 'Latency P50/P95, TTFT, substitutions, failure rates & API cost per 1M tokens',
    navTitle: 'Model Comparison',
    icon: Cpu,
    inNav: true,
    group: 'Capacity & Analytics',
  },
  {
    id: 'tokens',
    title: 'Token Analytics & Cache Accounting',
    subtitle: 'Canonical v2 non-overlapping token buckets & provider accounting semantics',
    navTitle: 'Token Analytics',
    icon: ChartAreaStacked,
    inNav: true,
    group: 'Capacity & Analytics',
  },
  {
    id: 'financial',
    title: 'Financial Analytics & Reconciliation',
    subtitle: 'Actual expenditure vs API-equivalent value, cost allocation & exact 0-micro audit',
    navTitle: 'Financial Analytics',
    icon: CircleDollar,
    inNav: true,
    group: 'Capacity & Analytics',
  },
  {
    id: 'providers',
    title: 'Provider Management',
    subtitle: 'Upstream channels, routing strategies & token accounting config',
    navTitle: 'Providers',
    icon: Server,
    inNav: true,
    group: 'Control Plane',
  },
  {
    id: 'credentials',
    title: 'Credentials & Client Attribution',
    subtitle: 'OAuth accounts, cooldown resets & HMAC-SHA256 client key attribution bindings',
    navTitle: 'Credentials',
    icon: Key,
    inNav: true,
    group: 'Control Plane',
  },
  {
    id: 'plugins',
    title: 'Plugins & Telemetry Collector',
    subtitle: 'Dynamic C ABI plugins, Usage Observer ring buffer & Plugin Store',
    navTitle: 'Plugins',
    icon: PlugConnection,
    inNav: true,
    group: 'Control Plane',
  },
  {
    id: 'pricing',
    title: 'Pricing Configuration',
    subtitle: 'Versioned decimal-safe pricing catalog with live dataset re-pricing',
    navTitle: 'Pricing Config',
    icon: TagDollar,
    inNav: true,
    group: 'Control Plane',
  },
  {
    id: 'settings',
    title: 'General Settings',
    subtitle: 'CLIProxyAPI v8 adapter, custom management.html rollback, SQLite retention & theme',
    navTitle: 'Settings',
    icon: Gear,
    inNav: true,
    group: 'Control Plane',
  },
];

export const App: React.FC = () => {
  const store = useOpsStore();
  const [compact, setCompact] = useState(false);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      setIsMobile(w < 768);
      if (w < 1100 && w >= 768) {
        setCompact(true);
      }
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const currentMeta = SCREENS.find((s) => s.id === store.screen) ?? SCREENS[0];

  const menuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    let lastGroup = '';
    for (const s of SCREENS) {
      if (!s.inNav) continue;
      if (lastGroup && lastGroup !== s.group) {
        items.push({ id: `div-${s.group}`, title: '', type: 'divider' });
      }
      lastGroup = s.group;
      const isCurrent =
        store.screen === s.id ||
        (s.id === 'subscriptions' && store.screen === 'subscription-detail') ||
        (s.id === 'harnesses' && store.screen === 'harness-detail');
      items.push({
        id: s.id,
        title: s.navTitle,
        icon: s.icon,
        current: isCurrent,
        onItemClick: () => {
          store.setScreen(s.id);
          setMobileMenuOpen(false);
        },
      });
    }
    return items;
  }, [store]);

  const renderScreen = () => {
    switch (store.screen) {
      case 'overview':
        return <OverviewScreen store={store} />;
      case 'live':
        return <LiveActivityScreen store={store} />;
      case 'subscriptions':
        return <SubscriptionsInventoryScreen store={store} />;
      case 'subscription-detail':
        return <SubscriptionDetailScreen store={store} />;
      case 'harnesses':
        return <HarnessesInventoryScreen store={store} />;
      case 'harness-detail':
        return <HarnessDetailScreen store={store} />;
      case 'financial':
        return <FinancialAnalyticsScreen store={store} />;
      case 'tokens':
        return <TokenAnalyticsScreen store={store} />;
      case 'models':
        return <ModelComparisonScreen store={store} />;
      case 'requests':
        return <RequestExplorerScreen store={store} />;
      case 'providers':
        return <ProviderManagementScreen store={store} />;
      case 'credentials':
        return <CredentialManagementScreen store={store} />;
      case 'plugins':
        return <PluginManagementScreen store={store} />;
      case 'pricing':
        return <PricingConfigScreen store={store} />;
      case 'settings':
        return <GeneralSettingsScreen store={store} />;
      default:
        return <OverviewScreen store={store} />;
    }
  };

  const mainContent = (
    <div className="ops-shell-main">
      {isMobile && (
        <div className="ops-mobile-nav-bar">
          <Flex alignItems="center" gap="spacing-2">
            <Button
              size="s"
              view="flat"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
            >
              <Icon data={Bars} size={18} />
            </Button>
            <Icon data={ChartColumn} size={18} />
            <Text variant="subheader-1">CLIProxy Ops</Text>
          </Flex>
          <Text variant="caption-2" color="secondary">{currentMeta.navTitle}</Text>
        </div>
      )}

      <FilterStrip store={store} title={currentMeta.title} subtitle={currentMeta.subtitle} />

      <div className="ops-content-scroll">{renderScreen()}</div>

      <RequestDetailDrawer
        event={store.selectedRequest}
        onClose={() => store.setSelectedRequest(null)}
        onOpenSubscription={store.openSubscriptionDetail}
        onOpenHarness={store.openHarnessDetail}
      />

      {isMobile && (
        <Drawer
          open={mobileMenuOpen}
          onOpenChange={setMobileMenuOpen}
          placement="left"
          size={270}
        >
          <div className="ops-drawer-body">
            <Flex direction="column" gap="spacing-2">
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="subheader-2">CLIProxy Ops Console</Text>
                <Button view="flat" size="s" onClick={() => setMobileMenuOpen(false)}>
                  <Icon data={Xmark} size={16} />
                </Button>
              </Flex>
              {SCREENS.filter((s) => s.inNav).map((s) => (
                <Button
                  key={s.id}
                  view={store.screen === s.id ? 'flat-action' : 'flat'}
                  size="m"
                  width="max"
                  onClick={() => {
                    store.setScreen(s.id);
                    setMobileMenuOpen(false);
                  }}
                >
                  <Flex alignItems="center" gap="spacing-2" style={{ width: '100%' }}>
                    <Icon data={s.icon} size={16} />
                    <span>{s.navTitle}</span>
                  </Flex>
                </Button>
              ))}
            </Flex>
          </div>
        </Drawer>
      )}
    </div>
  );

  return (
    <Provider theme={store.theme}>
      {isMobile ? (
        mainContent
      ) : (
        <AsideHeader
          logo={{
            text: 'CLIProxy Ops',
            icon: ChartColumn,
            onClick: () => store.setScreen('overview'),
          }}
          compact={compact}
          onChangeCompact={setCompact}
          menuDensity="compact"
          menuItems={menuItems}
          renderContent={() => mainContent}
        />
      )}
    </Provider>
  );
};
