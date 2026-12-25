import React, { useMemo } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import { Button, Flex, Icon, Label, Progress, Text } from '@gravity-ui/uikit';
import {
  ChevronRight,
  CircleCheck,
  Pulse,
  TriangleExclamation,
} from '@gravity-ui/icons';
import {
  ANCHOR_NOW_MS,
  formatDeltaPct,
  formatMs,
  formatNumber,
  formatPct,
  formatRelativeTime,
  formatTokensCompact,
  formatUsdMicros,
  type Provider,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsChart } from '../components/OpsChartView';
import { OpsTable } from '../components/OpsTable';

interface ProviderRow {
  provider: Provider;
  requests: number;
  errorRatePct: number;
  rateLimits: number;
  p95LatencyMs: number;
  tokens: number;
  apiEquivMicros: number;
}

export const OverviewScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, providers, accounts, collectionHealth, openSubscriptionDetail, setScreen, resetAccountCooldown } =
    store;
  const { overview, comparison, dailySeries, subscriptions, alerts } = snapshot;

  const trafficChartData = useMemo<ChartData>(() => {
    const categories = dailySeries.map((d) => d.dayKey.slice(5));
    return {
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'Successful Requests',
            stacking: 'normal',
            data: dailySeries.map((d, idx) => ({ x: idx, y: d.successRequests })),
          },
          {
            type: 'bar-x',
            name: 'Failed / 429',
            stacking: 'normal',
            data: dailySeries.map((d, idx) => ({ x: idx, y: d.failedRequests })),
          },
        ],
      },
      xAxis: {
        type: 'category',
        categories,
      },
      yAxis: [{ title: { text: 'Requests / Day' } }],
      legend: { enabled: true },
    };
  }, [dailySeries]);

  const latencyChartData = useMemo<ChartData>(() => {
    const categories = dailySeries.map((d) => d.dayKey.slice(5));
    return {
      series: {
        data: [
          {
            type: 'line',
            name: 'P95 Latency (ms)',
            data: dailySeries.map((d, idx) => ({ x: idx, y: d.p95LatencyMs })),
          },
          {
            type: 'line',
            name: 'Avg Latency (ms)',
            data: dailySeries.map((d, idx) => ({ x: idx, y: d.avgLatencyMs })),
          },
          {
            type: 'line',
            name: 'Avg TTFT (ms)',
            data: dailySeries.map((d, idx) => ({ x: idx, y: d.avgTtftMs ?? 0 })),
          },
        ],
      },
      xAxis: {
        type: 'category',
        categories,
      },
      yAxis: [{ title: { text: 'Milliseconds' } }],
      legend: { enabled: true },
    };
  }, [dailySeries]);

  const providerRows = useMemo<ProviderRow[]>(() => {
    return providers.map((prov) => {
      const pEvents = snapshot.filteredEvents.filter((e) => e.providerId === prov.id);
      const failed = pEvents.filter((e) => e.failed).length;
      const rl = pEvents.filter((e) => e.failureCategory === 'rate_limit').length;
      const lats = pEvents.map((e) => e.latencyMs).sort((a, b) => a - b);
      const p95 = lats.length > 0 ? lats[Math.floor(lats.length * 0.95)] ?? 0 : 0;
      const tokens = pEvents.reduce((a, e) => a + e.totalTokens, 0);
      const apiEquivMicros = pEvents.reduce((a, e) => a + (e.apiEquivMicros ?? 0), 0);
      return {
        provider: prov,
        requests: pEvents.length,
        errorRatePct: pEvents.length > 0 ? (failed / pEvents.length) * 100 : 0,
        rateLimits: rl,
        p95LatencyMs: p95,
        tokens,
        apiEquivMicros,
      };
    });
  }, [providers, snapshot.filteredEvents]);

  const providerColumns = useMemo<ColumnDef<ProviderRow, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Provider Channel',
        accessorFn: (r) => r.provider.displayName,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{row.original.provider.displayName}</Text>
            <Text variant="caption-2" color="secondary" className="ops-mono">
              {row.original.provider.routingStrategy} · {row.original.provider.tokenSemantics}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'status',
        header: 'Health',
        accessorFn: (r) => r.provider.status,
        cell: ({ row }) => {
          const accts = accounts.filter((a) => a.providerId === row.original.provider.id);
          const hasCooldown = accts.some((a) => a.status === 'cooldown');
          const activeCnt = accts.filter((a) => a.status === 'active').length;
          return (
            <Flex alignItems="center" gap="spacing-2">
              <Label size="xs" theme={hasCooldown ? 'warning' : 'success'}>
                {hasCooldown ? 'Cooldown' : 'Healthy'}
              </Label>
              <Text variant="caption-2" color="secondary" className="ops-num">
                {activeCnt}/{accts.length} accts
              </Text>
            </Flex>
          );
        },
      },
      {
        id: 'requests',
        header: 'Requests',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatNumber(row.original.requests)}</Text>,
      },
      {
        id: 'errorRate',
        header: 'Err / 429',
        accessorFn: (r) => r.errorRatePct,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-1">
            <Text
              variant="body-2"
              color={row.original.errorRatePct > 3 ? 'danger' : 'primary'}
              className="ops-num"
            >
              {formatPct(row.original.errorRatePct)}
            </Text>
            <Text variant="caption-2" color="secondary" className="ops-num">
              ({row.original.rateLimits}×429)
            </Text>
          </Flex>
        ),
      },
      {
        id: 'p95',
        header: 'P95 Latency',
        accessorFn: (r) => r.p95LatencyMs,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatMs(row.original.p95LatencyMs)}</Text>,
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (r) => r.tokens,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatTokensCompact(row.original.tokens)}</Text>,
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv',
        accessorFn: (r) => r.apiEquivMicros,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.apiEquivMicros)}
          </Text>
        ),
      },
    ],
    [accounts]
  );

  const cooldownAccounts = accounts.filter((a) => a.status === 'cooldown');
  const pressureSubs = [...subscriptions]
    .filter((s) => s.highestQuotaPct !== null)
    .sort((a, b) => (b.highestQuotaPct ?? 0) - (a.highestQuotaPct ?? 0));

  return (
    <Flex direction="column" gap="spacing-4">
      {/* Dense Operational KPI Strip */}
      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">TOTAL REQUESTS ({overview.windowDays}d)</Text>
          <Text variant="header-2" className="ops-num">{formatNumber(overview.totalRequests)}</Text>
          <Text variant="caption-2" color="secondary" className="ops-num">
            {formatNumber(overview.successRequests)} ok ·{' '}
            {comparison ? formatDeltaPct(comparison.requestsPct) : 'no cmp'}
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">FAILURES & 429 RATE</Text>
          <Text
            variant="header-2"
            color={overview.errorRatePct > 3 ? 'danger' : 'primary'}
            className="ops-num"
          >
            {formatPct(overview.errorRatePct, 2)}
          </Text>
          <Text variant="caption-2" color="secondary" className="ops-num">
            {formatNumber(overview.failedRequests)} failed ({formatNumber(overview.rateLimitRequests)}×429)
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">P95 LATENCY / TTFT</Text>
          <Text variant="header-2" className="ops-num">{formatMs(overview.p95LatencyMs)}</Text>
          <Text variant="caption-2" color="secondary" className="ops-num">
            avg {formatMs(overview.avgLatencyMs)} · TTFT {formatMs(overview.avgTtftMs)}
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">TOKENS & CACHE HIT</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(overview.totalTokens)}</Text>
          <Text variant="caption-2" color="secondary" className="ops-num">
            cache eff {formatPct(overview.cacheEfficiencyPct)} · {formatTokensCompact(overview.reasoningTokens)} reason
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">FLEET ACCOUNTS</Text>
          <Text variant="header-2" className="ops-num">
            {accounts.filter((a) => a.status === 'active').length}/{accounts.length}
          </Text>
          <Text variant="caption-2" color={cooldownAccounts.length > 0 ? 'warning' : 'positive'}>
            {cooldownAccounts.length > 0
              ? `${cooldownAccounts.length} in cooldown`
              : `${overview.activeProviders} providers active`}
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ACTUAL / API-EQUIV</Text>
          <Text variant="header-2" className="ops-num">
            {formatUsdMicros(overview.actualExpenditureMicros)}
          </Text>
          <Text
            variant="caption-2"
            color={overview.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="ops-num"
          >
            equiv {formatUsdMicros(overview.apiEquivMicros)} (
            {formatUsdMicros(overview.estimatedSavingsMicros, { signed: true })})
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">COLLECTOR HEALTH</Text>
          <Flex alignItems="center" gap="spacing-1">
            <Icon
              data={collectionHealth.status === 'healthy' ? CircleCheck : TriangleExclamation}
              size={16}
            />
            <Text variant="subheader-2">
              {collectionHealth.status === 'healthy' ? 'Nominal' : 'Degraded'}
            </Text>
          </Flex>
          <Text variant="caption-2" color="secondary" className="ops-num">
            {collectionHealth.avgPluginCallbackUs}µs hook · {collectionHealth.eventsDropped24h} dropped
          </Text>
        </div>
      </div>

      {/* Main Operations Grid: Left Traffic/Latency Charts, Right Quota Pressure & Active Incidents */}
      <div className="ops-grid-2-1">
        <Flex direction="column" gap="spacing-4">
          <div className="ops-panel">
            <div className="ops-panel-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-1">Request Throughput & Failure Volume</Text>
                <Text variant="caption-2" color="secondary">
                  Daily completed requests vs upstream failures / HTTP 429 bursts
                </Text>
              </Flex>
              <Button size="s" view="outlined" onClick={() => setScreen('live')}>
                <Icon data={Pulse} size={14} />
                Open Live Stream
              </Button>
            </div>
            <div className="ops-panel-body">
              <OpsChart data={trafficChartData} height={220} empty={dailySeries.length === 0} />
            </div>
          </div>

          <div className="ops-panel">
            <div className="ops-panel-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-1">Latency Percentiles & Streaming TTFT</Text>
                <Text variant="caption-2" color="secondary">
                  P95 end-to-end latency, average latency, and time to first token
                </Text>
              </Flex>
              <Button size="s" view="flat-secondary" onClick={() => setScreen('models')}>
                Model Diagnostics
                <Icon data={ChevronRight} size={14} />
              </Button>
            </div>
            <div className="ops-panel-body">
              <OpsChart data={latencyChartData} height={210} empty={dailySeries.length === 0} />
            </div>
          </div>
        </Flex>

        {/* Right Rail: Quota Pressure & Alerts */}
        <Flex direction="column" gap="spacing-4">
          <div className="ops-panel">
            <div className="ops-panel-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-1">Subscription Quota Pressure</Text>
                <Text variant="caption-2" color="secondary">
                  Click any subscription to inspect windows & accounts
                </Text>
              </Flex>
              <Button size="s" view="flat-secondary" onClick={() => setScreen('subscriptions')}>
                All ({subscriptions.length})
              </Button>
            </div>
            <div>
              {pressureSubs.slice(0, 5).map((sr) => {
                const topWindow = sr.subscription.quotaWindows[0];
                const pct = sr.highestQuotaPct ?? 0;
                const theme = pct >= 90 ? 'danger' : pct >= 80 ? 'warning' : 'success';
                return (
                  <div
                    key={sr.subscription.id}
                    className="ops-quota-row"
                    onClick={() => openSubscriptionDetail(sr.subscription.id)}
                  >
                    <Flex direction="column" gap="spacing-2">
                      <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                        <Text variant="body-2" style={{ flex: 1, minWidth: 0 }} ellipsis>
                          {sr.subscription.name}
                        </Text>
                        <Text variant="subheader-1" className="ops-num" color={pct >= 85 ? 'danger' : 'primary'}>
                          {formatPct(pct)}
                        </Text>
                      </Flex>
                      <Progress value={pct} size="xs" theme={theme} />
                      <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
                        <Label size="xs" theme={topWindow?.provenance === 'provider_reported' ? 'info' : 'normal'}>
                          {topWindow?.provenance === 'provider_reported' ? 'Provider-Reported' : 'Local Count'}
                        </Label>
                        <Text variant="caption-2" color="secondary">
                          {topWindow?.resetsAtMs
                            ? `Resets ${formatRelativeTime(topWindow.resetsAtMs, ANCHOR_NOW_MS)}`
                            : 'No reset window'}
                        </Text>
                      </Flex>
                    </Flex>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="ops-panel">
            <div className="ops-panel-header">
              <Text variant="subheader-1">Active Operational Alerts ({alerts.length})</Text>
              {cooldownAccounts.length > 0 && (
                <Button
                  size="xs"
                  view="outlined-warning"
                  onClick={() => cooldownAccounts.forEach((a) => resetAccountCooldown(a.id))}
                >
                  Reset Cooldowns
                </Button>
              )}
            </div>
            <div className="ops-panel-body">
              <Flex direction="column" gap="spacing-3">
                {alerts.slice(0, 5).map((al) => (
                  <Flex
                    key={al.id}
                    direction="column"
                    gap="spacing-1"
                    style={{
                      paddingBottom: 'var(--g-spacing-2)',
                      borderBottom: '1px solid var(--g-color-line-generic)',
                    }}
                  >
                    <Flex alignItems="center" gap="spacing-2">
                      <Label
                        size="xs"
                        theme={
                          al.severity === 'critical'
                            ? 'danger'
                            : al.severity === 'warning'
                            ? 'warning'
                            : 'info'
                        }
                      >
                        {al.severity.toUpperCase()}
                      </Label>
                      <Text variant="body-2">{al.title}</Text>
                    </Flex>
                    <Text variant="caption-2" color="secondary">
                      {al.detail}
                    </Text>
                  </Flex>
                ))}
              </Flex>
            </div>
          </div>
        </Flex>
      </div>

      {/* Dense Provider Fleet Health Table */}
      <div className="ops-panel">
        <div className="ops-panel-header">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">Provider Fleet & Routing Health</Text>
            <Text variant="caption-2" color="secondary">
              Token accounting semantics, account pool status, latency P95, and API-equivalent volume
            </Text>
          </Flex>
          <Button size="s" view="outlined" onClick={() => setScreen('providers')}>
            Manage Providers
          </Button>
        </div>
        <OpsTable
          data={providerRows}
          columns={providerColumns}
          initialSorting={[{ id: 'requests', desc: true }]}
          onRowClick={() => setScreen('providers')}
          minWidth={780}
        />
      </div>
    </Flex>
  );
};
