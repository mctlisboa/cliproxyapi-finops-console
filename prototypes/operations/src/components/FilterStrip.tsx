import React from 'react';
import {
  Button,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Switch,
  Text,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  Moon,
  Pause,
  Play,
  Pulse,
  Sun,
} from '@gravity-ui/icons';
import {
  HARNESSES,
  PROVIDERS,
  SUBSCRIPTIONS,
  type DateRangePreset,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';

const PRESET_OPTIONS: Array<{ value: DateRangePreset; content: string }> = [
  { value: '7d', content: '7d' },
  { value: '14d', content: '14d' },
  { value: '30d', content: '30d' },
  { value: '60d', content: '60d' },
  { value: '90d', content: '90d' },
];

export const FilterStrip: React.FC<{ store: OpsStore; title: string; subtitle?: string }> = ({
  store,
  title,
  subtitle,
}) => {
  const { filter, setFilter, setDatePreset, resetFilters, liveEnabled, setLiveEnabled, theme, setTheme, collectionHealth } =
    store;

  const hasActiveFilter =
    filter.providerId !== 'all' ||
    filter.subscriptionId !== 'all' ||
    filter.harnessId !== 'all' ||
    filter.preset !== '30d';

  return (
    <>
      <div className="ops-topbar">
        <Flex alignItems="center" justifyContent="space-between" gap="spacing-3" wrap="wrap">
          <Flex alignItems="center" gap="spacing-3" style={{ minWidth: 0, flex: 1 }}>
            <div style={{ minWidth: 0 }}>
              <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                <Text variant="subheader-2">{title}</Text>
                <Label size="xs" theme="info">
                  Synthetic 90d Data
                </Label>
                <Label
                  size="xs"
                  theme={collectionHealth.status === 'healthy' ? 'success' : 'warning'}
                  icon={<Icon data={Pulse} size={12} />}
                >
                  {collectionHealth.proxyVersion} · /v8 ·{' '}
                  {collectionHealth.collectionMode === 'native_plugin' ? 'Plugin OK' : 'Queue Mode'}
                </Label>
              </Flex>
              {subtitle && (
                <Text variant="caption-2" color="secondary">
                  {subtitle}
                </Text>
              )}
            </div>
          </Flex>

          <Flex alignItems="center" gap="spacing-2" style={{ flexShrink: 0 }} wrap="wrap">
            <Button
              size="s"
              view={liveEnabled ? 'outlined-success' : 'outlined'}
              onClick={() => setLiveEnabled(!liveEnabled)}
            >
              <Icon data={liveEnabled ? Pause : Play} size={14} />
              {liveEnabled ? 'Live Feed On' : 'Live Paused'}
            </Button>

            <Button
              size="s"
              view="outlined"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-label="Toggle color theme"
            >
              <Icon data={theme === 'dark' ? Sun : Moon} size={14} />
              {theme === 'dark' ? 'Light' : 'Dark'}
            </Button>
          </Flex>
        </Flex>
      </div>

      <div className="ops-filterbar">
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
              width={170}
              value={[filter.providerId]}
              onUpdate={(vals) => setFilter((f) => ({ ...f, providerId: vals[0] ?? 'all' }))}
              options={[
                { value: 'all', content: 'All Providers' },
                ...PROVIDERS.map((p) => ({ value: p.id, content: p.displayName })),
              ]}
            />

            <Select
              size="s"
              width={190}
              value={[filter.subscriptionId]}
              onUpdate={(vals) => setFilter((f) => ({ ...f, subscriptionId: vals[0] ?? 'all' }))}
              options={[
                { value: 'all', content: 'All Subscriptions' },
                ...SUBSCRIPTIONS.map((s) => ({ value: s.id, content: s.name })),
              ]}
            />

            <Select
              size="s"
              width={160}
              value={[filter.harnessId]}
              onUpdate={(vals) => setFilter((f) => ({ ...f, harnessId: vals[0] ?? 'all' }))}
              options={[
                { value: 'all', content: 'All Harnesses' },
                ...HARNESSES.map((h) => ({ value: h.id, content: h.displayName })),
              ]}
            />

            {hasActiveFilter && (
              <Button size="s" view="flat-secondary" onClick={resetFilters}>
                <Icon data={ArrowsRotateLeft} size={14} />
                Reset
              </Button>
            )}
          </Flex>

          <Flex alignItems="center" gap="spacing-3" style={{ flexShrink: 0 }}>
            <Switch
              size="m"
              checked={filter.comparePrevious}
              onUpdate={(checked) => setFilter((f) => ({ ...f, comparePrevious: checked }))}
              content="Compare prev period"
            />
          </Flex>
        </Flex>
      </div>
    </>
  );
};
