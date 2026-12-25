import React, { useState } from 'react';
import {
  Button,
  Drawer,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Switch,
  Tab,
  TabList,
  TabPanel,
  TabProvider,
  Text,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  Bars,
  CircleDollar,
  Cpu,
  CreditCard,
  Gear,
  Moon,
  Pause,
  Play,
  Sun,
  Terminal,
  Wallet,
  Xmark,
} from '@gravity-ui/icons';
import {
  PROJECTS,
  PROVIDERS,
  type AllocationMethod,
  type DateRangePreset,
} from '@cliproxy-finops/synthetic-data';
import {
  pillarForScreen,
  type FinOpsPillarId,
  type FinOpsScreenId,
  type FinOpsStore,
} from '../state/useFinOpsStore';

interface PillarDef {
  id: FinOpsPillarId;
  label: string;
  icon: typeof Wallet;
  defaultScreen: FinOpsScreenId;
  tabs: Array<{ id: FinOpsScreenId; label: string }>;
}

export const PILLARS: PillarDef[] = [
  {
    id: 'executive',
    label: 'FinOps',
    icon: CircleDollar,
    defaultScreen: 'overview',
    tabs: [
      { id: 'overview', label: 'FinOps Overview' },
      { id: 'financial', label: 'Financial Analytics & Budgets' },
      { id: 'live', label: 'Live Burn Ticker' },
    ],
  },
  {
    id: 'subscriptions',
    label: 'Subscriptions',
    icon: CreditCard,
    defaultScreen: 'subscriptions',
    tabs: [
      { id: 'subscriptions', label: 'Subscription Portfolio' },
      { id: 'subscription-detail', label: 'Subscription Deep-Dive' },
    ],
  },
  {
    id: 'harnesses',
    label: 'Harnesses',
    icon: Terminal,
    defaultScreen: 'harnesses',
    tabs: [
      { id: 'harnesses', label: 'Harnesses & Projects' },
      { id: 'harness-detail', label: 'Harness Deep-Dive' },
      { id: 'requests', label: 'Request Cost Ledger' },
    ],
  },
  {
    id: 'models',
    label: 'Models & Tokens',
    icon: Cpu,
    defaultScreen: 'tokens',
    tabs: [
      { id: 'tokens', label: 'Token & Cache Economics' },
      { id: 'models', label: 'Model Efficiency Frontier' },
    ],
  },
  {
    id: 'control',
    label: 'Proxy Control',
    icon: Gear,
    defaultScreen: 'pricing',
    tabs: [
      { id: 'pricing', label: 'Pricing Catalog' },
      { id: 'providers', label: 'Providers' },
      { id: 'credentials', label: 'Credentials & Keys' },
      { id: 'plugins', label: 'Plugins' },
      { id: 'settings', label: 'General Settings' },
    ],
  },
];

const PRESET_OPTIONS: Array<{ value: DateRangePreset; content: string }> = [
  { value: '7d', content: '7d' },
  { value: '14d', content: '14d' },
  { value: '30d', content: '30d' },
  { value: '60d', content: '60d' },
  { value: '90d', content: '90d' },
];

export const FinShellHeader: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const {
    screen,
    setScreen,
    filter,
    setFilter,
    setDatePreset,
    resetFilters,
    theme,
    setTheme,
    liveEnabled,
    setLiveEnabled,
    snapshot,
  } = store;

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const activePillarId = pillarForScreen(screen);
  const activePillar = PILLARS.find((p) => p.id === activePillarId) ?? PILLARS[0];

  const hasFilter =
    filter.providerId !== 'all' ||
    filter.projectId !== 'all' ||
    filter.allocationMethodOverride !== 'subscription_default' ||
    filter.preset !== '30d';

  return (
    <>
      <header className="fin-header">
        <div className="fin-header-inner">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-3" wrap="wrap">
            <Flex alignItems="center" gap="spacing-3" style={{ minWidth: 0 }}>
              <span className="fin-mobile-only">
                <Button
                  size="s"
                  view="flat"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="Open FinOps navigation"
                >
                  <Icon data={Bars} size={16} />
                </Button>
              </span>
              <Flex
                alignItems="center"
                gap="spacing-2"
                style={{ cursor: 'pointer', flexShrink: 0 }}
                onClick={() => setScreen('overview')}
              >
                <Icon data={Wallet} size={20} />
                <Text variant="subheader-2">CLIProxy FinOps</Text>
                <Label size="xs" theme="info">Synthetic 90d</Label>
              </Flex>

              <div className="fin-desktop-pillars">
                {PILLARS.map((p) => (
                  <Button
                    key={p.id}
                    size="s"
                    view={activePillarId === p.id ? 'flat-action' : 'flat-secondary'}
                    onClick={() => setScreen(p.defaultScreen)}
                  >
                    <Icon data={p.icon} size={14} />
                    {p.label}
                  </Button>
                ))}
              </div>
            </Flex>

            <Flex alignItems="center" gap="spacing-2" style={{ flexShrink: 0 }}>
              <Label size="xs" theme={snapshot.reconciliation.reconciled ? 'success' : 'danger'}>
                Reconciled $0.00
              </Label>
              <Button
                size="s"
                view={liveEnabled ? 'outlined-success' : 'outlined'}
                onClick={() => setLiveEnabled(!liveEnabled)}
              >
                <Icon data={liveEnabled ? Pause : Play} size={14} />
                {liveEnabled ? 'Live' : 'Paused'}
              </Button>
              <Button
                size="s"
                view="outlined"
                onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
                aria-label="Switch color theme"
              >
                <Icon data={theme === 'light' ? Moon : Sun} size={14} />
                {theme === 'light' ? 'Dark' : 'Light'}
              </Button>
            </Flex>
          </Flex>
        </div>
      </header>

      <div className="fin-scopebar">
        <div className="fin-scopebar-inner">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
            <Flex alignItems="center" gap="spacing-2" wrap="wrap">
              <SegmentedRadioGroup
                size="s"
                value={filter.preset === 'custom' ? '30d' : filter.preset}
                onUpdate={(v) => setDatePreset(v as DateRangePreset)}
                options={PRESET_OPTIONS}
              />

              <Select
                size="s"
                width={220}
                value={[filter.allocationMethodOverride]}
                onUpdate={(vals) =>
                  setFilter((f) => ({
                    ...f,
                    allocationMethodOverride:
                      (vals[0] as AllocationMethod | 'subscription_default') ??
                      'subscription_default',
                  }))
                }
                options={[
                  { value: 'subscription_default', content: 'Alloc: API-Equiv (Default)' },
                  { value: 'api_equivalent', content: 'Alloc: API-Equivalent Weight' },
                  { value: 'tokens', content: 'Alloc: Token Weight' },
                  { value: 'requests', content: 'Alloc: Request Weight' },
                ]}
              />

              <Select
                size="s"
                width={175}
                value={[filter.projectId]}
                onUpdate={(vals) => setFilter((f) => ({ ...f, projectId: vals[0] ?? 'all' }))}
                options={[
                  { value: 'all', content: 'All Projects' },
                  ...PROJECTS.map((p) => ({
                    value: p.id,
                    content: `${p.displayName} (${p.costCentre})`,
                  })),
                ]}
              />

              <Select
                size="s"
                width={175}
                value={[filter.providerId]}
                onUpdate={(vals) => setFilter((f) => ({ ...f, providerId: vals[0] ?? 'all' }))}
                options={[
                  { value: 'all', content: 'All Providers' },
                  ...PROVIDERS.map((p) => ({ value: p.id, content: p.displayName })),
                ]}
              />

              {hasFilter && (
                <Button size="s" view="flat-secondary" onClick={resetFilters}>
                  <Icon data={ArrowsRotateLeft} size={14} />
                  Reset
                </Button>
              )}
            </Flex>

            <Switch
              size="m"
              checked={filter.comparePrevious}
              onUpdate={(c) => setFilter((f) => ({ ...f, comparePrevious: c }))}
              content="Compare prev window"
            />
          </Flex>
        </div>
      </div>

      <div className="fin-subnav">
        <div className="fin-subnav-inner">
          <TabProvider value={screen} onUpdate={(v) => setScreen(v as FinOpsScreenId)}>
            <TabList size="m">
              {activePillar.tabs.map((t) => (
                <Tab key={t.id} value={t.id}>
                  {t.label}
                </Tab>
              ))}
            </TabList>
            {activePillar.tabs.map((t) => (
              <TabPanel key={t.id} value={t.id} />
            ))}
          </TabProvider>
        </div>
      </div>

      <Drawer open={mobileMenuOpen} onOpenChange={setMobileMenuOpen} placement="left" size={290}>
        <div className="fin-drawer-body">
          <Flex direction="column" gap="spacing-4">
            <Flex justifyContent="space-between" alignItems="center">
              <Text variant="subheader-2">CLIProxy FinOps</Text>
              <Button size="s" view="flat" onClick={() => setMobileMenuOpen(false)}>
                <Icon data={Xmark} size={16} />
              </Button>
            </Flex>
            {PILLARS.map((pillar) => (
              <Flex key={pillar.id} direction="column" gap="spacing-1">
                <Text variant="caption-2" color="secondary">{pillar.label.toUpperCase()}</Text>
                {pillar.tabs.map((t) => (
                  <Button
                    key={t.id}
                    size="m"
                    width="max"
                    view={screen === t.id ? 'flat-action' : 'flat'}
                    onClick={() => {
                      setScreen(t.id);
                      setMobileMenuOpen(false);
                    }}
                  >
                    <Flex style={{ width: '100%' }}>{t.label}</Flex>
                  </Button>
                ))}
              </Flex>
            ))}
          </Flex>
        </div>
      </Drawer>
    </>
  );
};
