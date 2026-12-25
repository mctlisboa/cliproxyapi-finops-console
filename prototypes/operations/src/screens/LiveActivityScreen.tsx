import React, { useMemo } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import { Button, Flex, Icon, Label, Text } from '@gravity-ui/uikit';
import { Pause, Play } from '@gravity-ui/icons';
import {
  HARNESSES,
  formatMs,
  formatNumber,
  formatTimestampShort,
  formatTokensCompact,
  formatUsdMicros,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsChart } from '../components/OpsChartView';
import { OpsTable } from '../components/OpsTable';

export const LiveActivityScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { allEvents, liveEvents, liveEnabled, setLiveEnabled, setSelectedRequest, collectionHealth } =
    store;

  const recentEvents = useMemo(() => {
    return [...allEvents].slice(-60).reverse();
  }, [allEvents]);

  const harnessMap = useMemo(() => new Map(HARNESSES.map((h) => [h.id, h.displayName])), []);

  const recentErrors = useMemo(() => recentEvents.filter((e) => e.failed), [recentEvents]);
  const recentRateLimits = useMemo(
    () => recentEvents.filter((e) => e.failureCategory === 'rate_limit'),
    [recentEvents]
  );

  const avgLat = useMemo(() => {
    if (recentEvents.length === 0) return 0;
    return Math.round(recentEvents.reduce((a, e) => a + e.latencyMs, 0) / recentEvents.length);
  }, [recentEvents]);

  const avgTtft = useMemo(() => {
    const withTtft = recentEvents.filter((e) => e.ttftMs !== null);
    if (withTtft.length === 0) return null;
    return Math.round(withTtft.reduce((a, e) => a + (e.ttftMs ?? 0), 0) / withTtft.length);
  }, [recentEvents]);

  const liveSeriesChart = useMemo<ChartData>(() => {
    const chronological = [...recentEvents].slice(0, 30).reverse();
    return {
      series: {
        data: [
          {
            type: 'line',
            name: 'Latency (ms)',
            data: chronological.map((e, i) => ({ x: i, y: e.latencyMs })),
          },
          {
            type: 'line',
            name: 'TTFT (ms)',
            data: chronological.map((e, i) => ({ x: i, y: e.ttftMs ?? 0 })),
          },
        ],
      },
      xAxis: {
        type: 'category',
        categories: chronological.map((e) => formatTimestampShort(e.requestedAtMs).slice(6)),
      },
      yAxis: [{ title: { text: 'ms' } }],
      legend: { enabled: true },
    };
  }, [recentEvents]);

  const liveTokensChart = useMemo<ChartData>(() => {
    const chronological = [...recentEvents].slice(0, 30).reverse();
    return {
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'Total Tokens',
            data: chronological.map((e, i) => ({ x: i, y: e.totalTokens })),
          },
        ],
      },
      xAxis: {
        type: 'category',
        categories: chronological.map((e) => formatTimestampShort(e.requestedAtMs).slice(6)),
      },
      yAxis: [{ title: { text: 'Tokens / Req' } }],
      legend: { enabled: false },
    };
  }, [recentEvents]);

  const columns = useMemo<ColumnDef<UsageEvent, unknown>[]>(
    () => [
      {
        id: 'time',
        header: 'Time (UTC)',
        accessorFn: (e) => e.requestedAtMs,
        cell: ({ row }) => (
          <Text variant="code-inline-1" color="secondary">
            {formatTimestampShort(row.original.requestedAtMs)}
          </Text>
        ),
      },
      {
        id: 'status',
        header: 'Status',
        accessorFn: (e) => e.httpStatus,
        cell: ({ row }) => (
          <Label
            size="xs"
            theme={
              row.original.failed
                ? row.original.httpStatus === 429
                  ? 'warning'
                  : 'danger'
                : 'success'
            }
          >
            {row.original.httpStatus}
          </Label>
        ),
      },
      {
        id: 'provider',
        header: 'Provider / Model',
        accessorFn: (e) => e.executedModel,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Label size="xs" theme="normal">{row.original.providerId}</Label>
            <Text variant="code-inline-1">{row.original.executedModel}</Text>
            {row.original.isSubstituted && (
              <Label size="xs" theme="warning">sub</Label>
            )}
          </Flex>
        ),
      },
      {
        id: 'harness',
        header: 'Harness',
        accessorFn: (e) => e.harnessId,
        cell: ({ row }) => (
          <Text variant="body-2">
            {harnessMap.get(row.original.harnessId) ?? row.original.harnessId}
          </Text>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens (Cache)',
        accessorFn: (e) => e.totalTokens,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatTokensCompact(row.original.totalTokens)}{' '}
            <Text variant="caption-2" color="secondary">
              ({formatTokensCompact(row.original.cacheReadTokens)} hit)
            </Text>
          </Text>
        ),
      },
      {
        id: 'latency',
        header: 'Latency / TTFT',
        accessorFn: (e) => e.latencyMs,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatMs(row.original.latencyMs)} / {formatMs(row.original.ttftMs)}
          </Text>
        ),
      },
      {
        id: 'cost',
        header: 'API-Equiv',
        accessorFn: (e) => e.apiEquivMicros ?? -1,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.apiEquivMicros, { decimals: 4 })}
          </Text>
        ),
      },
    ],
    [harnessMap]
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">STREAM STATUS</Text>
          <Flex alignItems="center" gap="spacing-2">
            <Label size="xs" theme={liveEnabled ? 'success' : 'normal'}>
              {liveEnabled ? 'STREAMING (2.5s)' : 'PAUSED'}
            </Label>
            <Button size="xs" view="outlined" onClick={() => setLiveEnabled(!liveEnabled)}>
              <Icon data={liveEnabled ? Pause : Play} size={12} />
            </Button>
          </Flex>
          <Text variant="caption-2" color="secondary" className="ops-num">
            +{liveEvents.length} simulated live ticks
          </Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">IN-FLIGHT (V8 SNAPSHOT)</Text>
          <Text variant="header-2" className="ops-num">{liveEnabled ? 4 + (liveEvents.length % 5) : 0}</Text>
          <Text variant="caption-2" color="secondary">active streaming turns</Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">RECENT LATENCY / TTFT</Text>
          <Text variant="header-2" className="ops-num">{formatMs(avgLat)}</Text>
          <Text variant="caption-2" color="secondary" className="ops-num">TTFT avg {formatMs(avgTtft)}</Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">RECENT ERRORS / 429</Text>
          <Text variant="header-2" color={recentErrors.length > 3 ? 'danger' : 'primary'} className="ops-num">
            {recentErrors.length} / {recentRateLimits.length}
          </Text>
          <Text variant="caption-2" color="secondary">in last 60 completions</Text>
        </div>

        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">PLUGIN RING BUFFER</Text>
          <Text variant="header-2" className="ops-num">
            {collectionHealth.bufferDepth} / {formatNumber(collectionHealth.bufferCapacity)}
          </Text>
          <Text variant="caption-2" color="positive">0 dropped · WAL spool 0 B</Text>
        </div>
      </div>

      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Live Request Latency & TTFT (Last 30)</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={liveSeriesChart} height={210} />
          </div>
        </div>

        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Live Token Throughput per Request (Last 30)</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={liveTokensChart} height={210} />
          </div>
        </div>
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">Recent Completed Requests (Click Row for Forensic Drawer)</Text>
            <Text variant="caption-2" color="secondary">
              Captured via Usage Observer plugin callback (usage.handle)
            </Text>
          </Flex>
        </div>
        <OpsTable
          data={recentEvents}
          columns={columns}
          onRowClick={(ev) => setSelectedRequest(ev)}
          minWidth={840}
        />
      </div>
    </Flex>
  );
};
