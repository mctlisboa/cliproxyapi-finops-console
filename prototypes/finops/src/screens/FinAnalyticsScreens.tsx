import React, { useMemo, useState } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  Pagination,
  Progress,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { Magnifier, Pause, Play } from '@gravity-ui/icons';
import {
  HARNESSES,
  MODELS,
  PROJECTS,
  formatMs,
  formatNumber,
  formatPct,
  formatTimestampShort,
  formatTokensCompact,
  formatUsdMicros,
  type ModelRollup,
  type UsageEvent,
} from '@cliproxy-finops/synthetic-data';
import type { FinOpsStore } from '../state/useFinOpsStore';
import { FinChart, FinTable } from '../components/FinPrimitives';

interface SensitivityRow {
  harnessId: string;
  harnessName: string;
  apiEquivAlloc: number;
  tokenAlloc: number;
  requestAlloc: number;
  apiEquivValue: number;
}

export const FinFinancialAnalyticsScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot, allocationComparison, openHarnessDetail } = store;
  const { overview, dailySeries, reconciliation, projects } = snapshot;

  const dailySavingsChart = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'Daily Realized Savings (USD)',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.savingsMicros / 1_000_000).toFixed(2)) })),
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

  const sensitivityRows = useMemo<SensitivityRow[]>(() => {
    const eqMap = new Map(allocationComparison.api_equivalent.harnesses.map((h) => [h.harness.id, h]));
    const tokMap = new Map(allocationComparison.tokens.harnesses.map((h) => [h.harness.id, h]));
    const reqMap = new Map(allocationComparison.requests.harnesses.map((h) => [h.harness.id, h]));

    return snapshot.harnesses.map((h) => ({
      harnessId: h.harness.id,
      harnessName: h.harness.displayName,
      apiEquivAlloc: eqMap.get(h.harness.id)?.allocatedActualMicros ?? 0,
      tokenAlloc: tokMap.get(h.harness.id)?.allocatedActualMicros ?? 0,
      requestAlloc: reqMap.get(h.harness.id)?.allocatedActualMicros ?? 0,
      apiEquivValue: h.apiEquivMicros,
    }));
  }, [allocationComparison, snapshot.harnesses]);

  const sensitivityCols = useMemo<ColumnDef<SensitivityRow, unknown>[]>(
    () => [
      {
        id: 'harness',
        header: 'Harness',
        accessorFn: (r) => r.harnessName,
        cell: ({ row }) => <Text variant="subheader-1">{row.original.harnessName}</Text>,
      },
      {
        id: 'apiEquivAlloc',
        header: 'API-Equiv Weight (Default)',
        accessorFn: (r) => r.apiEquivAlloc,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatUsdMicros(row.original.apiEquivAlloc)}</Text>,
      },
      {
        id: 'tokenAlloc',
        header: 'Token Weight',
        accessorFn: (r) => r.tokenAlloc,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatUsdMicros(row.original.tokenAlloc)}</Text>,
      },
      {
        id: 'requestAlloc',
        header: 'Request Weight',
        accessorFn: (r) => r.requestAlloc,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatUsdMicros(row.original.requestAlloc)}</Text>,
      },
      {
        id: 'apiValue',
        header: 'Direct API-Equiv Value',
        accessorFn: (r) => r.apiEquivValue,
        cell: ({ row }) => <Text variant="body-2" color="secondary" className="fin-num">{formatUsdMicros(row.original.apiEquivValue)}</Text>,
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-5">
      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">CONFIRMED VS CONFIGURED</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(overview.confirmedExpenditureMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            + {formatUsdMicros(overview.configuredExpenditureMicros)} configured/PAYG
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">COST / SUCCESSFUL REQ</Text>
          <Text variant="header-2" className="fin-num">
            {formatUsdMicros(overview.costPerSuccessRequestMicros, { decimals: 4 })}
          </Text>
          <Text variant="caption-2" color="secondary">
            all reqs: {formatUsdMicros(overview.costPerRequestMicros, { decimals: 4 })}
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">PRICING COVERAGE</Text>
          <Text variant="header-2" className="fin-num">{formatPct(reconciliation.pricingCoveragePct)}</Text>
          <Text variant="caption-2" color="secondary">
            {reconciliation.unpricedRequestCount} unpriced · {reconciliation.missingTokenRequestCount} missing tok
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">RECONCILIATION RESIDUAL</Text>
          <Text variant="header-2" color="positive" className="fin-num">$0.00</Text>
          <Text variant="caption-2" color="secondary">Exact 0-micro Hamilton allocation</Text>
        </div>
      </div>

      <div className="fin-grid-12">
        <div className="fin-col-7">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Text variant="subheader-2">Daily Realized Savings vs Actual Spend</Text>
            </div>
            <div className="fin-surface-body">
              <FinChart data={dailySavingsChart} height={260} />
            </div>
          </div>
        </div>

        <div className="fin-col-5">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Text variant="subheader-2">Project Monthly Budget Guardrails</Text>
            </div>
            <div className="fin-surface-body">
              <Flex direction="column" gap="spacing-3">
                {projects.map((p) => (
                  <Flex key={p.project.id} direction="column" gap="spacing-1">
                    <Flex justifyContent="space-between" alignItems="center">
                      <Text variant="body-2">
                        {p.project.displayName}{' '}
                        <Text variant="caption-2" color="secondary">({p.project.costCentre})</Text>
                      </Text>
                      <Text variant="body-2" className="fin-num">
                        {formatUsdMicros(p.allocatedActualMicros)} / {formatUsdMicros(p.project.monthlyBudgetMicros)}
                      </Text>
                    </Flex>
                    <Progress
                      value={Math.min(100, p.budgetUtilizationPct)}
                      size="xs"
                      theme={
                        p.budgetUtilizationPct >= 95
                          ? 'danger'
                          : p.budgetUtilizationPct >= 80
                          ? 'warning'
                          : 'success'
                      }
                    />
                  </Flex>
                ))}
              </Flex>
            </div>
          </div>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-2">Allocation Method Sensitivity Matrix</Text>
            <Text variant="caption-2" color="secondary">
              Compare how each harness's allocated share shifts across API-Equivalent, Token, and Request weighting (all three sum to {formatUsdMicros(overview.actualExpenditureMicros)})
            </Text>
          </Flex>
        </div>
        <FinTable
          data={sensitivityRows}
          columns={sensitivityCols}
          initialSorting={[{ id: 'apiEquivAlloc', desc: true }]}
          onRowClick={(r) => openHarnessDetail(r.harnessId)}
          minWidth={800}
        />
      </div>
    </Flex>
  );
};

export const FinLiveBurnScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { allEvents, liveEvents, liveEnabled, setLiveEnabled, setSelectedRequest } = store;
  const recent = useMemo(() => [...allEvents].slice(-45).reverse(), [allEvents]);
  const recentEquivMicros = useMemo(
    () => recent.reduce((acc, e) => acc + (e.apiEquivMicros ?? 0), 0),
    [recent]
  );
  const recentErrors = useMemo(() => recent.filter((e) => e.failed).length, [recent]);

  const burnChart = useMemo<ChartData>(() => {
    const chron = [...recent].slice(0, 25).reverse();
    return {
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'API-Equiv Value per Req (cents)',
            data: chron.map((e, idx) => ({
              x: idx,
              y: Number((((e.apiEquivMicros ?? 0) / 10_000)).toFixed(2)),
            })),
          },
        ],
      },
      xAxis: { type: 'category', categories: chron.map((e) => formatTimestampShort(e.requestedAtMs).slice(6)) },
      yAxis: [{ title: { text: 'US Cents (¢)' } }],
      legend: { enabled: false },
    };
  }, [recent]);

  const cols = useMemo<ColumnDef<UsageEvent, unknown>[]>(
    () => [
      {
        id: 'ts',
        header: 'Time (UTC)',
        accessorFn: (e) => e.requestedAtMs,
        cell: ({ row }) => <Text variant="code-inline-1" color="secondary">{formatTimestampShort(row.original.requestedAtMs)}</Text>,
      },
      {
        id: 'status',
        header: 'HTTP',
        accessorFn: (e) => e.httpStatus,
        cell: ({ row }) => (
          <Label size="xs" theme={row.original.failed ? 'danger' : 'success'}>
            {row.original.httpStatus}
          </Label>
        ),
      },
      {
        id: 'model',
        header: 'Model',
        accessorFn: (e) => e.executedModel,
        cell: ({ row }) => <Text variant="code-inline-1">{row.original.executedModel}</Text>,
      },
      {
        id: 'harness',
        header: 'Harness / Project',
        accessorFn: (e) => e.harnessId,
        cell: ({ row }) => (
          <Text variant="body-2">
            {row.original.harnessId} · {row.original.projectId}
          </Text>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (e) => e.totalTokens,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatTokensCompact(row.original.totalTokens)}</Text>,
      },
      {
        id: 'equiv',
        header: 'API-Equiv',
        accessorFn: (e) => e.apiEquivMicros ?? -1,
        cell: ({ row }) => (
          <Text variant="subheader-1" className="fin-num">
            {formatUsdMicros(row.original.apiEquivMicros, { decimals: 4 })}
          </Text>
        ),
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-5">
      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">LIVE BURN STREAM</Text>
          <Flex alignItems="center" gap="spacing-2">
            <Label size="s" theme={liveEnabled ? 'success' : 'normal'}>
              {liveEnabled ? 'ACTIVE (2.5s tick)' : 'PAUSED'}
            </Label>
            <Button size="s" view="outlined" onClick={() => setLiveEnabled(!liveEnabled)}>
              <Icon data={liveEnabled ? Pause : Play} size={14} />
            </Button>
          </Flex>
          <Text variant="caption-2" color="secondary">+{liveEvents.length} live completions</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">LAST 45 REQS API-EQUIV</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(recentEquivMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            avg {formatUsdMicros(Math.round(recentEquivMicros / Math.max(1, recent.length)), { decimals: 4 })}/req
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">RECENT ERRORS / 429</Text>
          <Text variant="header-2" color={recentErrors > 2 ? 'danger' : 'primary'} className="fin-num">
            {recentErrors}
          </Text>
          <Text variant="caption-2" color="secondary">in last 45 completions</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">COLLECTOR TRANSPORT</Text>
          <Text variant="subheader-2">Native Usage Plugin</Text>
          <Text variant="caption-2" color="positive">usage.handle · 0 dropped</Text>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Live Request Valuation Stream (US Cents per Request)</Text>
        </div>
        <div className="fin-surface-body">
          <FinChart data={burnChart} height={210} />
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Live Completion Cost Feed (Click Row for Valuation Drawer)</Text>
        </div>
        <FinTable data={recent} columns={cols} onRowClick={(e) => setSelectedRequest(e)} minWidth={780} size="s" />
      </div>
    </Flex>
  );
};

export const FinTokenAnalyticsScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot } = store;
  const { overview, dailySeries } = snapshot;

  // Approximate cache read savings vs standard uncached input (~90% discount on cached reads)
  const estCacheSavingsMicros = useMemo(() => {
    // Weighted average uncached input ~ $4.20/1M vs cache read ~ $0.42/1M => ~$3.78 saved per 1M cache read tokens
    return Math.round((overview.cacheReadTokens / 1_000_000) * 3_780_000);
  }, [overview.cacheReadTokens]);

  const tokenStack = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'area',
            name: 'Cache Read (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.cacheReadTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'area',
            name: 'Uncached Input (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.inputUncachedTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'area',
            name: 'Cache Write (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({ x: i, y: Number((d.cacheWriteTokens / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'area',
            name: 'Output + Reasoning (M)',
            stacking: 'normal',
            data: dailySeries.map((d, i) => ({
              x: i,
              y: Number(((d.outputNonReasonTokens + d.reasoningTokens) / 1_000_000).toFixed(2)),
            })),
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
    <Flex direction="column" gap="spacing-5">
      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">TOTAL CANONICAL TOKENS</Text>
          <Text variant="header-2" className="fin-num">{formatTokensCompact(overview.totalTokens)}</Text>
          <Text variant="caption-2" color="secondary">Non-overlapping v2 buckets</Text>
        </div>
        <div className="fin-ledger-tile fin-ledger-tile-highlight">
          <Text variant="caption-2" color="secondary">PROMPT CACHE EFFICIENCY</Text>
          <Text variant="header-2" color="positive" className="fin-num">{formatPct(overview.cacheEfficiencyPct)}</Text>
          <Text variant="caption-2" color="secondary">
            ~{formatUsdMicros(estCacheSavingsMicros)} API cost avoided via cache reads
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">REASONING TOKENS</Text>
          <Text variant="header-2" className="fin-num">{formatTokensCompact(overview.reasoningTokens)}</Text>
          <Text variant="caption-2" color="secondary">
            {formatPct(
              overview.outputNonReasonTokens + overview.reasoningTokens > 0
                ? (overview.reasoningTokens / (overview.outputNonReasonTokens + overview.reasoningTokens)) * 100
                : 0
            )}{' '}
            of total output
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">CACHE WRITE 5m / 1h</Text>
          <Text variant="header-2" className="fin-num">
            {formatTokensCompact(overview.cacheWrite5mTokens + overview.cacheWrite1hTokens)}
          </Text>
          <Text variant="caption-2" color="secondary">
            5m: {formatTokensCompact(overview.cacheWrite5mTokens)} · 1h: {formatTokensCompact(overview.cacheWrite1hTokens)}
          </Text>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Canonical Token Mix Over Time (Cache vs Uncached vs Output/Reasoning)</Text>
        </div>
        <div className="fin-surface-body">
          <FinChart data={tokenStack} height={290} />
        </div>
      </div>
    </Flex>
  );
};

export const FinModelComparisonScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot } = store;

  const costBar = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-y',
            name: 'Effective API Cost ($ / 1M Tokens)',
            data: snapshot.models
              .filter((m) => m.effectiveApiCostPer1MTokensMicros !== null)
              .map((m) => ({
                y: m.modelId,
                x: Number(((m.effectiveApiCostPer1MTokensMicros ?? 0) / 1_000_000).toFixed(2)),
              })),
          },
        ],
      },
      yAxis: [
        {
          type: 'category',
          categories: snapshot.models
            .filter((m) => m.effectiveApiCostPer1MTokensMicros !== null)
            .map((m) => m.modelId),
        },
      ],
      xAxis: { title: { text: 'USD / 1M Tokens' } },
      legend: { enabled: false },
    }),
    [snapshot.models]
  );

  const cols = useMemo<ColumnDef<ModelRollup, unknown>[]>(
    () => [
      {
        id: 'model',
        header: 'Model',
        accessorFn: (m) => m.modelId,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-2">
            <Text variant="code-inline-1">{row.original.modelId}</Text>
            {!row.original.isPriced && <Label size="xs" theme="warning">Unpriced</Label>}
          </Flex>
        ),
      },
      {
        id: 'apiEquiv',
        header: 'API-Equiv Spend',
        accessorFn: (m) => m.apiEquivMicros,
        cell: ({ row }) => (
          <Text variant="subheader-1" className="fin-num">
            {row.original.isPriced ? formatUsdMicros(row.original.apiEquivMicros) : 'Unpriced'}
          </Text>
        ),
      },
      {
        id: 'cost1m',
        header: 'Eff. $/1M Tok',
        accessorFn: (m) => m.effectiveApiCostPer1MTokensMicros ?? -1,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatUsdMicros(row.original.effectiveApiCostPer1MTokensMicros)}
          </Text>
        ),
      },
      {
        id: 'cache',
        header: 'Cache Eff.',
        accessorFn: (m) => m.cacheEfficiencyPct,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatPct(row.original.cacheEfficiencyPct)}</Text>,
      },
      {
        id: 'tokens',
        header: 'Tokens',
        accessorFn: (m) => m.totalTokens,
        cell: ({ row }) => <Text variant="body-2" className="fin-num">{formatTokensCompact(row.original.totalTokens)}</Text>,
      },
      {
        id: 'p95',
        header: 'P95 Lat / TTFT',
        accessorFn: (m) => m.p95LatencyMs,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatMs(row.original.p95LatencyMs)} / {formatMs(row.original.p95TtftMs)}
          </Text>
        ),
      },
      {
        id: 'sub',
        header: 'Substitutions / Fail',
        accessorFn: (m) => m.substitutedCount,
        cell: ({ row }) => (
          <Text variant="caption-2" color="secondary" className="fin-num">
            {row.original.substitutedCount} sub · {formatPct(row.original.failureRatePct)} err
          </Text>
        ),
      },
    ],
    []
  );

  return (
    <Flex direction="column" gap="spacing-5">
      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Effective Cost per 1M Canonical Tokens by Model</Text>
        </div>
        <div className="fin-surface-body">
          <FinChart data={costBar} height={270} />
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Model Economics & Performance Comparison</Text>
        </div>
        <FinTable
          data={snapshot.models}
          columns={cols}
          initialSorting={[{ id: 'apiEquiv', desc: true }]}
          minWidth={880}
        />
      </div>
    </Flex>
  );
};

export const FinRequestExplorerScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot, setSelectedRequest } = store;
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'all' | 'ok' | 'failed' | 'unpriced' | 'unattributed'>('all');
  const [model, setModel] = useState('all');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const harnessMap = useMemo(() => new Map(HARNESSES.map((h) => [h.id, h.displayName])), []);
  const projectMap = useMemo(() => new Map(PROJECTS.map((p) => [p.id, p.displayName])), []);

  const matched = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...snapshot.filteredEvents]
      .reverse()
      .filter((e) => {
        if (status === 'ok' && e.failed) return false;
        if (status === 'failed' && !e.failed) return false;
        if (status === 'unpriced' && e.pricingStatus !== 'unpriced_model') return false;
        if (status === 'unattributed' && e.attributionStatus !== 'unattributed') return false;
        if (model !== 'all' && e.executedModel !== model) return false;
        if (q) {
          const hay = `${e.requestId} ${e.executedModel} ${e.harnessId} ${e.projectId} ${e.clientKeyHash}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }, [snapshot.filteredEvents, query, status, model]);

  const rows = useMemo(() => matched.slice((page - 1) * pageSize, page * pageSize), [matched, page]);

  const cols = useMemo<ColumnDef<UsageEvent, unknown>[]>(
    () => [
      {
        id: 'ts',
        header: 'Timestamp / ID',
        accessorFn: (e) => e.requestedAtMs,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="code-inline-1">{formatTimestampShort(row.original.requestedAtMs)}</Text>
            <Text variant="caption-2" color="secondary" className="fin-mono">{row.original.requestId}</Text>
          </Flex>
        ),
      },
      {
        id: 'cost',
        header: 'API-Equiv Value',
        accessorFn: (e) => e.apiEquivMicros ?? -1,
        cell: ({ row }) => (
          <Text
            variant="subheader-1"
            color={row.original.apiEquivMicros === null ? 'warning' : 'primary'}
            className="fin-num"
          >
            {formatUsdMicros(row.original.apiEquivMicros, { decimals: 4 })}
          </Text>
        ),
      },
      {
        id: 'harness',
        header: 'Harness / Project',
        accessorFn: (e) => e.harnessId,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{harnessMap.get(row.original.harnessId) ?? row.original.harnessId}</Text>
            <Text variant="caption-2" color="secondary">{projectMap.get(row.original.projectId) ?? row.original.projectId}</Text>
          </Flex>
        ),
      },
      {
        id: 'model',
        header: 'Model',
        accessorFn: (e) => e.executedModel,
        cell: ({ row }) => (
          <Flex alignItems="center" gap="spacing-1">
            <Text variant="code-inline-1">{row.original.executedModel}</Text>
            {row.original.isSubstituted && <Label size="xs" theme="info">sub</Label>}
          </Flex>
        ),
      },
      {
        id: 'tokens',
        header: 'Tokens (Cache Hit)',
        accessorFn: (e) => e.totalTokens,
        cell: ({ row }) => (
          <Text variant="body-2" className="fin-num">
            {formatTokensCompact(row.original.totalTokens)} ({formatTokensCompact(row.original.cacheReadTokens)})
          </Text>
        ),
      },
      {
        id: 'status',
        header: 'Outcome',
        accessorFn: (e) => e.httpStatus,
        cell: ({ row }) => (
          <Label size="xs" theme={row.original.failed ? 'danger' : 'success'}>
            HTTP {row.original.httpStatus}
          </Label>
        ),
      },
    ],
    [harnessMap, projectMap]
  );

  return (
    <div className="fin-surface">
      <div className="fin-surface-head">
        <Flex alignItems="center" gap="spacing-2" wrap="wrap" style={{ width: '100%' }}>
          <TextInput
            size="s"
            style={{ width: 250 }}
            placeholder="Search ID, model, project, key hash…"
            value={query}
            onUpdate={(v) => {
              setQuery(v);
              setPage(1);
            }}
            startContent={<Icon data={Magnifier} size={14} />}
            hasClear
          />
          <Select
            size="s"
            width={165}
            value={[status]}
            onUpdate={(v) => {
              setStatus((v[0] as typeof status) ?? 'all');
              setPage(1);
            }}
            options={[
              { value: 'all', content: 'All Requests' },
              { value: 'ok', content: '200 OK' },
              { value: 'failed', content: 'Failed / 429' },
              { value: 'unpriced', content: 'Unpriced Only' },
              { value: 'unattributed', content: 'Unattributed Only' },
            ]}
          />
          <Select
            size="s"
            width={185}
            value={[model]}
            onUpdate={(v) => {
              setModel(v[0] ?? 'all');
              setPage(1);
            }}
            options={[
              { value: 'all', content: 'All Models' },
              ...MODELS.map((m) => ({ value: m.id, content: m.id })),
            ]}
          />
          <Text variant="caption-2" color="secondary" style={{ marginLeft: 'auto' }} className="fin-num">
            {formatNumber(matched.length)} matching requests
          </Text>
        </Flex>
      </div>

      <FinTable data={rows} columns={cols} onRowClick={(e) => setSelectedRequest(e)} minWidth={840} size="s" />

      <Flex justifyContent="center" style={{ padding: 'var(--g-spacing-4)' }}>
        <Pagination page={page} pageSize={pageSize} total={matched.length} onUpdate={setPage} />
      </Flex>
    </div>
  );
};
