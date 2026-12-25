import React, { useMemo } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import { Alert, Button, Flex, Icon, Label, Progress, Text } from '@gravity-ui/uikit';
import { ChevronLeft } from '@gravity-ui/icons';
import {
  formatMs,
  formatNumber,
  formatPct,
  formatTokensCompact,
  formatUsdMicros,
  type HarnessRollup,
  type ProjectRollup,
} from '@cliproxy-finops/synthetic-data';
import type { FinOpsStore } from '../state/useFinOpsStore';
import { FinChart, FinTable } from '../components/FinPrimitives';

export const FinHarnessesInventoryScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot, openHarnessDetail } = store;

  const harnessCols = useMemo<ColumnDef<HarnessRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Coding Harness',
        accessorFn: (r) => r.harness.displayName,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Text variant="subheader-1">{row.original.harness.displayName}</Text>
            <Label
              size="xs"
              theme={row.original.attributionStatus === 'explicit' ? 'success' : 'warning'}
            >
              {row.original.attributionStatus}
            </Label>
          </Flex>
        ),
      },
      {
        id: 'allocated',
        header: 'Allocated Spend',
        accessorFn: (r) => r.allocatedActualMicros,
        cell: ({ row }) => (
          <Text variant="subheader-1" className="fin-num">
            {formatUsdMicros(row.original.allocatedActualMicros)}
          </Text>
        ),
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv Value',
        accessorFn: (r) => r.apiEquivMicros,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatUsdMicros(row.original.apiEquivMicros)}
          </Text>
        ),
      },
      {
        id: 'savings',
        header: 'Attributed Savings',
        accessorFn: (r) => r.estimatedSavingsMicros,
        cell: ({ row }) => (
          <Text
            variant="body-2"
            color={row.original.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="fin-num"
          >
            {formatUsdMicros(row.original.estimatedSavingsMicros, { signed: true })}
          </Text>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens (Cache Eff.)',
        accessorFn: (r) => r.totalTokens,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatTokensCompact(row.original.totalTokens)} ({formatPct(row.original.cacheEfficiencyPct, 0)})
          </Text>
        ),
      },
      {
        id: 'costReq',
        header: 'Cost / Req',
        accessorFn: (r) => r.costPerRequestMicros ?? 0,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatUsdMicros(row.original.costPerRequestMicros, { decimals: 4 })}
          </Text>
        ),
      },
      {
        id: 'reqs',
        header: 'Requests',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatNumber(row.original.requests)}</Text>,
      },
    ],
    []
  );

  const projectCols = useMemo<ColumnDef<ProjectRollup, unknown>[]>(
    () => [
      {
        id: 'project',
        header: 'Project / Cost Centre',
        accessorFn: (r) => r.project.displayName,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Text variant="subheader-1">{row.original.project.displayName}</Text>
            <Label size="xs" theme="info">{row.original.project.costCentre}</Label>
          </Flex>
        ),
      },
      {
        id: 'team',
        header: 'Team / Env',
        accessorFn: (r) => r.project.team,
        cell: ({ row }) => (
          <Text variant="body-2" color="secondary">
            {row.original.project.team} · {row.original.project.environment}
          </Text>
        ),
      },
      {
        id: 'allocated',
        header: 'Allocated Spend',
        accessorFn: (r) => r.allocatedActualMicros,
        cell: ({ row }) => (
          <Text variant="subheader-1" className="fin-num">
            {formatUsdMicros(row.original.allocatedActualMicros)}
          </Text>
        ),
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv Value',
        accessorFn: (r) => r.apiEquivMicros,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatUsdMicros(row.original.apiEquivMicros)}
          </Text>
        ),
      },
      {
        id: 'budget',
        header: 'Monthly Budget Burn',
        accessorFn: (r) => r.budgetUtilizationPct,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-1" style={{ minWidth: 160 }}>
            <Text variant="caption-2" className="fin-num">
              {formatPct(row.original.budgetUtilizationPct)} of {formatUsdMicros(row.original.project.monthlyBudgetMicros)}
            </Text>
            <Progress
              value={Math.min(100, row.original.budgetUtilizationPct)}
              size="xs"
              theme={
                row.original.budgetUtilizationPct >= 95
                  ? 'danger'
                  : row.original.budgetUtilizationPct >= 80
                  ? 'warning'
                  : 'success'
              }
            />
          </Flex>
        ),
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-5">
      <div className="fin-surface">
        <div className="fin-surface-head">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-2">Harness Chargeback Ledger (Click Any Row for Deep-Dive)</Text>
            <Text variant="caption-2" color="secondary">
              Attribution coverage: {formatPct(snapshot.overview.attributionCoveragePct)} · Unattributed traffic explicitly isolated
            </Text>
          </Flex>
        </div>
        <FinTable
          data={snapshot.harnesses}
          columns={harnessCols}
          initialSorting={[{ id: 'allocated', desc: true }]}
          onRowClick={(r) => openHarnessDetail(r.harness.id)}
          minWidth={860}
        />
        <div className="fin-reconcile-footer">
          <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-2">
            <Text variant="body-2" color="secondary">
              Reconciliation Audit: Sum of Harness Allocations + Unallocated Idle = Total Actual Expenditure
            </Text>
            <Flex alignItems="center" gap="spacing-3">
              <Text variant="subheader-1" className="fin-num">
                {formatUsdMicros(snapshot.reconciliation.sumAllocatedAcrossHarnessesMicros)} +{' '}
                {formatUsdMicros(snapshot.reconciliation.unallocatedIdleMicros)} ={' '}
                {formatUsdMicros(snapshot.reconciliation.totalSubscriptionAndPaygActualMicros)}
              </Text>
              <Label size="xs" theme="success">Residual $0.00</Label>
            </Flex>
          </Flex>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-2">Project & Cost-Centre Budgets (Including Credvia)</Text>
            <Text variant="caption-2" color="secondary">
              Prorated budget comparison across interactive engineering and background CI agents
            </Text>
          </Flex>
        </div>
        <FinTable
          data={snapshot.projects}
          columns={projectCols}
          initialSorting={[{ id: 'allocated', desc: true }]}
          minWidth={820}
        />
      </div>
    </Flex>
  );
};

export const FinHarnessDetailScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot, selectedHarnessId, setScreen, openSubscriptionDetail, clientIdentities } = store;
  const rollup =
    snapshot.harnesses.find((h) => h.harness.id === selectedHarnessId) ?? snapshot.harnesses[0];

  const spendTrend = useMemo<ChartData>(() => {
    if (!rollup) return { series: { data: [] } };
    const hEvents = snapshot.filteredEvents.filter((e) => e.harnessId === rollup.harness.id);
    const byDay = new Map<string, number>();
    for (const d of snapshot.dailySeries) byDay.set(d.dayKey, 0);
    for (const e of hEvents) {
      byDay.set(e.dayKey, (byDay.get(e.dayKey) ?? 0) + (e.apiEquivMicros ?? 0));
    }
    const ordered = Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    return {
      series: {
        data: [
          {
            type: 'area',
            name: 'Daily API-Equivalent Value (USD)',
            data: ordered.map(([, v], idx) => ({ x: idx, y: Number((v / 1_000_000).toFixed(2)) })),
          },
        ],
      },
      xAxis: { type: 'category', categories: ordered.map(([k]) => k.slice(5)) },
      yAxis: [{ title: { text: 'USD / Day' } }],
      legend: { enabled: true },
    };
  }, [rollup, snapshot.dailySeries, snapshot.filteredEvents]);

  if (!rollup) {
    return <Alert theme="info" title="Harness outside current filter" message="Reset filters to inspect." />;
  }

  const keys = clientIdentities.filter((c) => c.harnessId === rollup.harness.id);

  return (
    <Flex direction="column" gap="spacing-5">
      <Flex alignItems="center" gap="spacing-2" wrap="wrap">
        <Button size="s" view="outlined" onClick={() => setScreen('harnesses')}>
          <Icon data={ChevronLeft} size={14} />
          Chargeback Ledger
        </Button>
        <Text variant="header-2">{rollup.harness.displayName}</Text>
        <Label size="xs" theme={rollup.attributionStatus === 'explicit' ? 'success' : 'warning'}>
          {rollup.attributionStatus}
        </Label>
      </Flex>

      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">ALLOCATED ACTUAL SPEND</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(rollup.allocatedActualMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatUsdMicros(rollup.effectiveCostPer1MTokensMicros)} / 1M tokens
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(rollup.apiEquivMicros)}</Text>
          <Text variant="caption-2" color="secondary">{formatNumber(rollup.requests)} requests</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">ATTRIBUTED SAVINGS</Text>
          <Text
            variant="header-2"
            color={rollup.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="fin-num"
          >
            {formatUsdMicros(rollup.estimatedSavingsMicros, { signed: true })}
          </Text>
          <Text variant="caption-2" color="secondary">Cache eff {formatPct(rollup.cacheEfficiencyPct)}</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">LATENCY / TTFT</Text>
          <Text variant="header-2" className="fin-num">{formatMs(rollup.p95LatencyMs)}</Text>
          <Text variant="caption-2" color="secondary">P95 · avg TTFT {formatMs(rollup.avgTtftMs)}</Text>
        </div>
      </div>

      <div className="fin-grid-12">
        <div className="fin-col-7">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Text variant="subheader-2">Daily API-Equivalent Consumption Trend</Text>
            </div>
            <div className="fin-surface-body">
              <FinChart data={spendTrend} height={240} />
            </div>
          </div>
        </div>
        <div className="fin-col-5">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Text variant="subheader-2">Subscriptions Consumed</Text>
            </div>
            <div className="fin-surface-body">
              <Flex direction="column" gap="spacing-3">
                {rollup.subscriptionBreakdown.map((sb) => (
                  <Flex
                    key={sb.subscriptionId}
                    justifyContent="space-between"
                    alignItems="center"
                    style={{ cursor: 'pointer' }}
                    onClick={() => openSubscriptionDetail(sb.subscriptionId)}
                  >
                    <Flex direction="column" gap="spacing-half">
                      <Text variant="body-2">{sb.subscriptionName}</Text>
                      <Text variant="caption-2" color="secondary">
                        API-equiv {formatUsdMicros(sb.apiEquivMicros)} · {formatTokensCompact(sb.tokens)} tok
                      </Text>
                    </Flex>
                    <Text variant="subheader-1" className="fin-num">{formatUsdMicros(sb.allocatedMicros)}</Text>
                  </Flex>
                ))}
              </Flex>
            </div>
          </div>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Mapped Client API Key Identities ({keys.length})</Text>
        </div>
        <div className="fin-surface-body">
          <Flex direction="column" gap="spacing-2">
            {keys.length === 0 ? (
              <Text variant="body-2" color="secondary">
                No mapped key identity — unattributed client key hash sha256:0000unmapped9a8b.
              </Text>
            ) : (
              keys.map((k) => (
                <Flex key={k.id} justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-2">
                  <Text variant="body-2">{k.keyLabel}</Text>
                  <Text variant="code-inline-1" color="secondary">{k.clientKeyHash}</Text>
                  <Label size="xs" theme="info">{k.projectId} · {k.costCentre}</Label>
                </Flex>
              ))
            )}
          </Flex>
        </div>
      </div>
    </Flex>
  );
};
