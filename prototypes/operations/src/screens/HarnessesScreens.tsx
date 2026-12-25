import React, { useMemo, useState } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  Progress,
  Tab,
  TabList,
  TabPanel,
  TabProvider,
  Text,
} from '@gravity-ui/uikit';
import { ChevronLeft } from '@gravity-ui/icons';
import {
  formatMs,
  formatNumber,
  formatPct,
  formatTokensCompact,
  formatUsdMicros,
  type AgentRollup,
  type HarnessRollup,
  type ProjectRollup,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsChart } from '../components/OpsChartView';
import { OpsTable } from '../components/OpsTable';

export const HarnessesInventoryScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, openHarnessDetail } = store;
  const [tab, setTab] = useState<'harnesses' | 'projects' | 'agents'>('harnesses');

  const harnessCols = useMemo<ColumnDef<HarnessRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Coding Harness / Client',
        accessorFn: (r) => r.harness.displayName,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Flex alignItems="center" gap="spacing-2">
              <Text variant="body-2">{row.original.harness.displayName}</Text>
              <Label
                size="xs"
                theme={row.original.attributionStatus === 'explicit' ? 'success' : 'warning'}
              >
                {row.original.attributionStatus}
              </Label>
            </Flex>
            <Text variant="caption-2" color="secondary">{row.original.harness.category}</Text>
          </Flex>
        ),
      },
      {
        id: 'requests',
        header: 'Requests',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatNumber(row.original.requests)}</Text>,
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (r) => r.totalTokens,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatTokensCompact(row.original.totalTokens)}</Text>,
      },
      {
        id: 'cache',
        header: 'Cache Eff.',
        accessorFn: (r) => r.cacheEfficiencyPct,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatPct(row.original.cacheEfficiencyPct)}</Text>,
      },
      {
        id: 'p95',
        header: 'P95 Lat / TTFT',
        accessorFn: (r) => r.p95LatencyMs,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatMs(row.original.p95LatencyMs)} / {formatMs(row.original.avgTtftMs)}
          </Text>
        ),
      },
      {
        id: 'allocated',
        header: 'Allocated Spend',
        accessorFn: (r) => r.allocatedActualMicros,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.allocatedActualMicros)}
          </Text>
        ),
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
      {
        id: 'savings',
        header: 'Est. Savings',
        accessorFn: (r) => r.estimatedSavingsMicros,
        cell: ({ row }) => (
          <Text
            variant="body-2"
            color={row.original.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="ops-num"
          >
            {formatUsdMicros(row.original.estimatedSavingsMicros, { signed: true })}
          </Text>
        ),
      },
    ],
    []
  );

  const projectCols = useMemo<ColumnDef<ProjectRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Project',
        accessorFn: (r) => r.project.displayName,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Flex alignItems="center" gap="spacing-2">
              <Text variant="body-2">{row.original.project.displayName}</Text>
              <Label size="xs" theme="normal">{row.original.project.costCentre}</Label>
            </Flex>
            <Text variant="caption-2" color="secondary">
              {row.original.project.team} · env:{row.original.project.environment}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'requests',
        header: 'Requests',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatNumber(row.original.requests)}</Text>,
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (r) => r.totalTokens,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatTokensCompact(row.original.totalTokens)}</Text>,
      },
      {
        id: 'allocated',
        header: 'Allocated Spend',
        accessorFn: (r) => r.allocatedActualMicros,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.allocatedActualMicros)}</Text>,
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv',
        accessorFn: (r) => r.apiEquivMicros,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.apiEquivMicros)}</Text>,
      },
      {
        id: 'budget',
        header: 'Budget Utilization',
        accessorFn: (r) => r.budgetUtilizationPct,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-1" style={{ minWidth: 130 }}>
            <Text variant="caption-2" className="ops-num">
              {formatPct(row.original.budgetUtilizationPct)} of {formatUsdMicros(row.original.project.monthlyBudgetMicros)}/mo
            </Text>
            <Progress
              value={Math.min(100, row.original.budgetUtilizationPct)}
              size="xs"
              theme={row.original.budgetUtilizationPct >= 95 ? 'danger' : row.original.budgetUtilizationPct >= 80 ? 'warning' : 'info'}
            />
          </Flex>
        ),
      },
    ],
    []
  );

  const agentCols = useMemo<ColumnDef<AgentRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Agent / Workload',
        accessorFn: (r) => r.agent.displayName,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{row.original.agent.displayName}</Text>
            <Text variant="caption-2" color="secondary">{row.original.agent.agentKind}</Text>
          </Flex>
        ),
      },
      {
        id: 'project',
        header: 'Project',
        accessorFn: (r) => r.projectName,
        cell: ({ row }) => <Text variant="body-2">{row.original.projectName}</Text>,
      },
      {
        id: 'harness',
        header: 'Harness',
        accessorFn: (r) => r.harnessName,
        cell: ({ row }) => <Label size="xs" theme="info">{row.original.harnessName}</Label>,
      },
      {
        id: 'requests',
        header: 'Reqs (Failed)',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatNumber(row.original.requests)} ({row.original.failedRequests})
          </Text>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (r) => r.totalTokens,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatTokensCompact(row.original.totalTokens)}</Text>,
      },
      {
        id: 'allocated',
        header: 'Allocated Spend',
        accessorFn: (r) => r.allocatedActualMicros,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.allocatedActualMicros)}</Text>,
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ATTRIBUTION COVERAGE</Text>
          <Text variant="header-2" className="ops-num">{formatPct(snapshot.overview.attributionCoveragePct)}</Text>
          <Text variant="caption-2" color="secondary">Explicit client API key HMAC mapping</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">RECONCILED HARNESS SPEND</Text>
          <Text variant="header-2" className="ops-num">
            {formatUsdMicros(snapshot.reconciliation.sumAllocatedAcrossHarnessesMicros)}
          </Text>
          <Text variant="caption-2" color="positive">Residual: $0.00 (0 micros)</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">TOP PROJECT (CREDVIA)</Text>
          <Text variant="header-2" className="ops-num">
            {formatUsdMicros(
              snapshot.projects.find((p) => p.project.id === 'credvia')?.allocatedActualMicros ?? 0
            )}
          </Text>
          <Text variant="caption-2" color="secondary">Cost centre CC-104</Text>
        </div>
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <TabProvider value={tab} onUpdate={(v) => setTab(v as typeof tab)}>
            <TabList size="m">
              <Tab value="harnesses">Harnesses ({snapshot.harnesses.length})</Tab>
              <Tab value="projects">Projects & Cost Centres ({snapshot.projects.length})</Tab>
              <Tab value="agents">Background & Interactive Agents ({snapshot.agents.length})</Tab>
            </TabList>
            <TabPanel value="harnesses" />
            <TabPanel value="projects" />
            <TabPanel value="agents" />
          </TabProvider>
        </div>

        {tab === 'harnesses' && (
          <OpsTable
            data={snapshot.harnesses}
            columns={harnessCols}
            initialSorting={[{ id: 'allocated', desc: true }]}
            onRowClick={(r) => openHarnessDetail(r.harness.id)}
            minWidth={860}
          />
        )}
        {tab === 'projects' && (
          <OpsTable
            data={snapshot.projects}
            columns={projectCols}
            initialSorting={[{ id: 'allocated', desc: true }]}
            minWidth={780}
          />
        )}
        {tab === 'agents' && (
          <OpsTable
            data={snapshot.agents}
            columns={agentCols}
            initialSorting={[{ id: 'allocated', desc: true }]}
            minWidth={760}
          />
        )}
      </div>
    </Flex>
  );
};

export const HarnessDetailScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, selectedHarnessId, setScreen, openSubscriptionDetail, clientIdentities } = store;

  const rollup =
    snapshot.harnesses.find((h) => h.harness.id === selectedHarnessId) ?? snapshot.harnesses[0];

  const trendChart = useMemo<ChartData>(() => {
    if (!rollup) return { series: { data: [] } };
    const hEvents = snapshot.filteredEvents.filter((e) => e.harnessId === rollup.harness.id);
    const byDay = new Map<string, { tokens: number; reqs: number }>();
    for (const d of snapshot.dailySeries) byDay.set(d.dayKey, { tokens: 0, reqs: 0 });
    for (const e of hEvents) {
      const b = byDay.get(e.dayKey);
      if (!b) continue;
      b.tokens += e.totalTokens;
      b.reqs += 1;
    }
    const ordered = Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    return {
      series: {
        data: [
          {
            type: 'area',
            name: 'Tokens (Millions)',
            data: ordered.map(([, v], i) => ({ x: i, y: Number((v.tokens / 1_000_000).toFixed(2)) })),
          },
        ],
      },
      xAxis: { type: 'category', categories: ordered.map(([k]) => k.slice(5)) },
      yAxis: [{ title: { text: 'M Tokens' } }],
      legend: { enabled: true },
    };
  }, [rollup, snapshot.dailySeries, snapshot.filteredEvents]);

  if (!rollup) {
    return (
      <Alert
        theme="info"
        title="Harness outside current filter"
        message="Reset filters to inspect this harness."
      />
    );
  }

  const boundKeys = clientIdentities.filter((c) => c.harnessId === rollup.harness.id);

  return (
    <Flex direction="column" gap="spacing-4">
      <Flex alignItems="center" gap="spacing-2" wrap="wrap">
        <Button size="s" view="outlined" onClick={() => setScreen('harnesses')}>
          <Icon data={ChevronLeft} size={14} />
          All Harnesses
        </Button>
        <Text variant="header-2">{rollup.harness.displayName}</Text>
        <Label size="xs" theme={rollup.attributionStatus === 'explicit' ? 'success' : 'warning'}>
          {rollup.attributionStatus}
        </Label>
      </Flex>

      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ALLOCATED ACTUAL SPEND</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(rollup.allocatedActualMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatUsdMicros(rollup.costPerRequestMicros, { decimals: 4 })}/req
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(rollup.apiEquivMicros)}</Text>
          <Text
            variant="caption-2"
            color={rollup.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
          >
            Savings {formatUsdMicros(rollup.estimatedSavingsMicros, { signed: true })}
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">TOTAL TOKENS & CACHE</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(rollup.totalTokens)}</Text>
          <Text variant="caption-2" color="secondary">Cache eff {formatPct(rollup.cacheEfficiencyPct)}</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">LATENCY P95 / TTFT</Text>
          <Text variant="header-2" className="ops-num">{formatMs(rollup.p95LatencyMs)}</Text>
          <Text variant="caption-2" color="secondary">
            avg {formatMs(rollup.avgLatencyMs)} · TTFT {formatMs(rollup.avgTtftMs)}
          </Text>
        </div>
      </div>

      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Daily Token Volume Trend</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={trendChart} height={220} />
          </div>
        </div>

        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Subscription Cost Consumption</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-3">
              {rollup.subscriptionBreakdown.map((sb) => (
                <Flex
                  key={sb.subscriptionId}
                  alignItems="center"
                  justifyContent="space-between"
                  gap="spacing-2"
                  style={{ cursor: 'pointer' }}
                  onClick={() => openSubscriptionDetail(sb.subscriptionId)}
                >
                  <Flex direction="column" gap="spacing-half">
                    <Text variant="body-2">{sb.subscriptionName}</Text>
                    <Text variant="caption-2" color="secondary" className="ops-num">
                      {formatTokensCompact(sb.tokens)} tokens · API-equiv {formatUsdMicros(sb.apiEquivMicros)}
                    </Text>
                  </Flex>
                  <Text variant="subheader-1" className="ops-num">
                    {formatUsdMicros(sb.allocatedMicros)}
                  </Text>
                </Flex>
              ))}
            </Flex>
          </div>
        </div>
      </div>

      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Model Mix</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-3">
              {rollup.topModels.map((m) => (
                <Flex key={m.modelId} justifyContent="space-between" alignItems="center">
                  <Text variant="code-inline-1">{m.modelId}</Text>
                  <Text variant="body-2" className="ops-num">
                    {formatNumber(m.requests)} reqs · {formatTokensCompact(m.tokens)} ·{' '}
                    {formatUsdMicros(m.apiEquivMicros)}
                  </Text>
                </Flex>
              ))}
            </Flex>
          </div>
        </div>

        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Bound Pseudonymous Client Keys ({boundKeys.length})</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-3">
              {boundKeys.length === 0 ? (
                <Text variant="body-2" color="secondary">
                  Unmapped client key hash (sha256:0000unmapped9a8b). Assign in Credentials.
                </Text>
              ) : (
                boundKeys.map((k) => (
                  <Flex key={k.id} direction="column" gap="spacing-half">
                    <Flex justifyContent="space-between" alignItems="center">
                      <Text variant="body-2">{k.keyLabel}</Text>
                      <Label size="xs" theme="normal">{k.costCentre}</Label>
                    </Flex>
                    <Text variant="caption-2" color="secondary" className="ops-mono">
                      {k.clientKeyHash} · {k.team} · env:{k.environment}
                    </Text>
                  </Flex>
                ))
              )}
            </Flex>
          </div>
        </div>
      </div>
    </Flex>
  );
};
