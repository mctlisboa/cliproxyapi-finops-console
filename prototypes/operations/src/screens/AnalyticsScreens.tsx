import React, { useMemo } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import { Alert, Flex, Label, Select, Text } from '@gravity-ui/uikit';
import {
  PROVIDERS,
  formatMs,
  formatNumber,
  formatPct,
  formatTokensCompact,
  formatUsdMicros,
  type AllocationMethod,
  type ModelRollup,
  type SubscriptionRollup,
} from '@cliproxy-finops/synthetic-data';
import type { OpsStore } from '../state/useOpsStore';
import { OpsChart } from '../components/OpsChartView';
import { OpsTable } from '../components/OpsTable';

export const FinancialAnalyticsScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, filter, setFilter, openSubscriptionDetail } = store;
  const { overview, dailySeries, reconciliation, subscriptions } = snapshot;

  const spendChart = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'area',
            name: 'API-Equivalent Cost (USD)',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.apiEquivMicros / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'line',
            name: 'Actual Expenditure (USD)',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.actualExpenditureMicros / 1_000_000).toFixed(2)) })),
          },
        ],
      },
      xAxis: { type: 'category', categories: dailySeries.map((d) => d.dayKey.slice(5)) },
      yAxis: [{ title: { text: 'USD / Day' } }],
      legend: { enabled: true },
    }),
    [dailySeries]
  );

  const allocBar = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-y',
            name: 'Allocated Actual (USD)',
            data: snapshot.harnesses.map((h) => ({
              y: h.harness.displayName,
              x: Number((h.allocatedActualMicros / 1_000_000).toFixed(2)),
            })),
          },
          {
            type: 'bar-y',
            name: 'API-Equiv Value (USD)',
            data: snapshot.harnesses.map((h) => ({
              y: h.harness.displayName,
              x: Number((h.apiEquivMicros / 1_000_000).toFixed(2)),
            })),
          },
        ],
      },
      yAxis: [{ type: 'category', categories: snapshot.harnesses.map((h) => h.harness.displayName) }],
      xAxis: { title: { text: 'USD' } },
      legend: { enabled: true },
    }),
    [snapshot.harnesses]
  );

  const subCols = useMemo<ColumnDef<SubscriptionRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Subscription',
        accessorFn: (r) => r.subscription.name,
        cell: ({ row }) => <Text variant="body-2">{row.original.subscription.name}</Text>,
      },
      {
        id: 'provenance',
        header: 'Cost Provenance',
        accessorFn: (r) => r.subscription.costProvenance,
        cell: ({ row }) => (
          <Label
            size="xs"
            theme={row.original.subscription.costProvenance === 'confirmed_invoice' ? 'success' : 'info'}
          >
            {row.original.subscription.costProvenance}
          </Label>
        ),
      },
      {
        id: 'actual',
        header: 'Actual Spend',
        accessorFn: (r) => r.actualExpenditureMicros,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.actualExpenditureMicros)}</Text>,
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv',
        accessorFn: (r) => r.apiEquivMicros,
        cell: ({ row }) => <Text variant="body-2" className="ops-num">{formatUsdMicros(row.original.apiEquivMicros)}</Text>,
      },
      {
        id: 'savings',
        header: 'Est. Savings',
        accessorFn: (r) => r.savingsMicros,
        cell: ({ row }) => (
          <Text
            variant="body-2"
            color={row.original.savingsMicros >= 0 ? 'positive' : 'danger'}
            className="ops-num"
          >
            {formatUsdMicros(row.original.savingsMicros, { signed: true })}
          </Text>
        ),
      },
      {
        id: 'breakeven',
        header: 'Break-Even',
        accessorFn: (r) => r.breakEvenRatio ?? 0,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {row.original.breakEvenRatio !== null ? `${row.original.breakEvenRatio.toFixed(2)}×` : 'PAYG'}
          </Text>
        ),
      },
      {
        id: 'costPer1M',
        header: 'Eff. $/1M Tok',
        accessorFn: (r) => r.effectiveCostPer1MTokensMicros ?? 0,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.effectiveCostPer1MTokensMicros)}
          </Text>
        ),
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <Flex justifyContent="space-between" alignItems="center" gap="spacing-2" wrap="wrap">
        <Flex alignItems="center" gap="spacing-2">
          <Label size="s" theme={reconciliation.reconciled ? 'success' : 'danger'}>
            {reconciliation.reconciled
              ? 'Reconciled: 0.000000 USD residual'
              : `Residual ${reconciliation.residualMicros} micros`}
          </Label>
          <Label size="s" theme={reconciliation.pricingCoveragePct >= 95 ? 'info' : 'warning'}>
            Pricing Coverage: {formatPct(reconciliation.pricingCoveragePct)} ({reconciliation.unpricedRequestCount} unpriced)
          </Label>
        </Flex>
        <Select
          size="s"
          width={230}
          value={[filter.allocationMethodOverride]}
          onUpdate={(vals) =>
            setFilter((f) => ({
              ...f,
              allocationMethodOverride: (vals[0] as AllocationMethod | 'subscription_default') ?? 'subscription_default',
            }))
          }
          options={[
            { value: 'subscription_default', content: 'Allocation: Subscription Default' },
            { value: 'api_equivalent', content: 'Override: API-Equivalent Weight' },
            { value: 'tokens', content: 'Override: Token Weight' },
            { value: 'requests', content: 'Override: Request Weight' },
          ]}
        />
      </Flex>

      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(overview.actualExpenditureMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatUsdMicros(overview.confirmedExpenditureMicros)} confirmed ·{' '}
            {formatUsdMicros(overview.configuredExpenditureMicros)} est/PAYG
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT COST</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(overview.apiEquivMicros)}</Text>
          <Text variant="caption-2" color="secondary">Excludes {reconciliation.unpricedRequestCount} unpriced reqs</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ESTIMATED SAVINGS</Text>
          <Text
            variant="header-2"
            color={overview.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="ops-num"
          >
            {formatUsdMicros(overview.estimatedSavingsMicros, { signed: true })}
          </Text>
          <Text variant="caption-2" color="secondary">
            {overview.underutilizedSubscriptionCount} underutilized sub(s)
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">MONTHLY FORECAST</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(overview.monthlyForecastMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            Eff. {formatUsdMicros(overview.effectiveCostPer1MTokensMicros)}/1M tok
          </Text>
        </div>
      </div>

      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Actual Expenditure vs API-Equivalent Value</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={spendChart} height={240} />
          </div>
        </div>
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Harness Cost Allocation vs API-Equivalent</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={allocBar} height={240} />
          </div>
        </div>
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Subscription Economics & Break-Even Ledger</Text>
        </div>
        <OpsTable
          data={subscriptions}
          columns={subCols}
          initialSorting={[{ id: 'savings', desc: true }]}
          onRowClick={(r) => openSubscriptionDetail(r.subscription.id)}
          minWidth={840}
        />
      </div>
    </Flex>
  );
};

export const TokenAnalyticsScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot } = store;
  const { overview, dailySeries } = snapshot;

  const stackedTokensChart = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'Cache Read (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.cacheReadTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'Uncached Input (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.inputUncachedTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'Cache Write (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.cacheWriteTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'Output (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.outputNonReasonTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'Reasoning (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.reasoningTokens / 1_000_000).toFixed(2)) })),
          },
        ],
      },
      xAxis: { type: 'category', categories: dailySeries.map((d) => d.dayKey.slice(5)) },
      yAxis: [{ title: { text: 'Millions of Tokens' } }],
      legend: { enabled: true },
    }),
    [dailySeries]
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <Alert
        theme="info"
        view="outlined"
        title="Canonical Non-Overlapping Token Accounting (CLIProxyAPI v8 Schema v2)"
        message="Cache and reasoning tokens are normalized per provider semantics (Claude: Independent; Gemini: SeparateReasoning; OpenAI/Codex/OpenRouter: Subset) so totals never double-count."
      />

      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">TOTAL CANONICAL TOKENS</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(overview.totalTokens)}</Text>
          <Text variant="caption-2" color="secondary">Zero overlap across 6 buckets</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">CACHE READ / EFFICIENCY</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(overview.cacheReadTokens)}</Text>
          <Text variant="caption-2" color="positive">{formatPct(overview.cacheEfficiencyPct)} of total input</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">CACHE WRITE (5m / 1h)</Text>
          <Text variant="header-2" className="ops-num">
            {formatTokensCompact(overview.cacheWrite5mTokens + overview.cacheWrite1hTokens)}
          </Text>
          <Text variant="caption-2" color="secondary">
            5m: {formatTokensCompact(overview.cacheWrite5mTokens)} · 1h: {formatTokensCompact(overview.cacheWrite1hTokens)}
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">OUTPUT / REASONING</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(overview.outputNonReasonTokens)}</Text>
          <Text variant="caption-2" color="secondary">
            + {formatTokensCompact(overview.reasoningTokens)} reasoning tokens
          </Text>
        </div>
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Daily Canonical Token Composition</Text>
        </div>
        <div className="ops-panel-body">
          <OpsChart data={stackedTokensChart} height={280} />
        </div>
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Provider Token Accounting Semantics Matrix</Text>
        </div>
        <div className="ops-panel-body">
          <div className="ops-grid-3">
            {PROVIDERS.map((p) => (
              <Flex
                key={p.id}
                direction="column"
                gap="spacing-1"
                style={{
                  padding: 'var(--g-spacing-3)',
                  border: '1px solid var(--g-color-line-generic)',
                  borderRadius: 'var(--g-border-radius-s)',
                }}
              >
                <Flex justifyContent="space-between" alignItems="center">
                  <Text variant="subheader-1">{p.displayName}</Text>
                  <Label size="xs" theme="info">{p.tokenSemantics}</Label>
                </Flex>
                <Text variant="caption-2" color="secondary">
                  {p.tokenSemantics === 'independent'
                    ? 'Cache read, cache write (5m/1h), and reasoning are reported separately from base input/output.'
                    : p.tokenSemantics === 'separate_reasoning'
                    ? 'Cache read is subset of input; thoughtsTokenCount is separate from candidatesTokenCount.'
                    : 'Cache read is subset of prompt_tokens; reasoning is subset of completion_tokens.'}
                </Text>
              </Flex>
            ))}
          </div>
        </div>
      </div>
    </Flex>
  );
};

export const ModelComparisonScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot } = store;

  const columns = useMemo<ColumnDef<ModelRollup, unknown>[]>(
    () => [
      {
        id: 'model',
        header: 'Model',
        accessorFn: (r) => r.displayName,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Flex alignItems="center" gap="spacing-2">
              <Text variant="code-inline-1">{row.original.modelId}</Text>
              {!row.original.isPriced && <Label size="xs" theme="warning">Unpriced</Label>}
            </Flex>
            <Text variant="caption-2" color="secondary">{row.original.providerName}</Text>
          </Flex>
        ),
      },
      {
        id: 'exec',
        header: 'Exec / Substituted',
        accessorFn: (r) => r.executedCount,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatNumber(row.original.executedCount)}{' '}
            <Text variant="caption-2" color="secondary">({row.original.substitutedCount} sub)</Text>
          </Text>
        ),
      },
      {
        id: 'tokens',
        header: 'Total Tokens',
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
        id: 'latency',
        header: 'Latency P50 / P95',
        accessorFn: (r) => r.p95LatencyMs,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatMs(row.original.p50LatencyMs)} / {formatMs(row.original.p95LatencyMs)}
          </Text>
        ),
      },
      {
        id: 'ttft',
        header: 'TTFT P50 / P95',
        accessorFn: (r) => r.p95TtftMs ?? 0,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatMs(row.original.p50TtftMs)} / {formatMs(row.original.p95TtftMs)}
          </Text>
        ),
      },
      {
        id: 'fail',
        header: 'Fail Rate',
        accessorFn: (r) => r.failureRatePct,
        cell: ({ row }) => (
          <Text
            variant="body-2"
            color={row.original.failureRatePct > 3.5 ? 'danger' : 'primary'}
            className="ops-num"
          >
            {formatPct(row.original.failureRatePct)}
          </Text>
        ),
      },
      {
        id: 'cost1m',
        header: 'API $/1M Tok',
        accessorFn: (r) => r.effectiveApiCostPer1MTokensMicros ?? -1,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.effectiveApiCostPer1MTokensMicros)}
          </Text>
        ),
      },
    ],
    []
  );

  const latencyBar = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-y',
            name: 'P50 Latency (ms)',
            data: snapshot.models.slice(0, 10).map((m) => ({ y: m.modelId, x: m.p50LatencyMs })),
          },
          {
            type: 'bar-y',
            name: 'P95 Latency (ms)',
            data: snapshot.models.slice(0, 10).map((m) => ({ y: m.modelId, x: m.p95LatencyMs })),
          },
        ],
      },
      yAxis: [{ type: 'category', categories: snapshot.models.slice(0, 10).map((m) => m.modelId) }],
      xAxis: { title: { text: 'Milliseconds' } },
      legend: { enabled: true },
    }),
    [snapshot.models]
  );

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Model Performance, Substitution & Economics ({snapshot.models.length})</Text>
        </div>
        <OpsTable
          data={snapshot.models}
          columns={columns}
          initialSorting={[{ id: 'tokens', desc: true }]}
          minWidth={940}
        />
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Latency Percentiles by Model (P50 vs P95)</Text>
        </div>
        <div className="ops-panel-body">
          <OpsChart data={latencyBar} height={290} />
        </div>
      </div>
    </Flex>
  );
};
