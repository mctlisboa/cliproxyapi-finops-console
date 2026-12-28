import React, { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Flex,
  Icon,
  Label,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { ChevronLeft, ChevronRight, Xmark } from '@gravity-ui/icons';
import { ConsoleChart, ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import { computeAnalyticsSnapshot, getSyntheticEvents } from '@cliproxy-finops/synthetic-data';
import { dateRangeToMs, useConsole } from '../state/consoleStore';

export const FinancialAnalyticsScreen: React.FC = () => {
  const { dataMode, liveSummary, syntheticSnapshot, syntheticSchedules, syntheticSubscriptions } = useConsole();

  const sensitivityRows = useMemo(() => {
    if (dataMode === 'live') {
      return (liveSummary?.harnesses ?? []).map((h) => ({
        harness: h.harness_id,
        currency: h.currency ?? 'USD',
        mixed: Boolean(h.mixed_currencies),
        currencyTotals: h.currency_totals,
        apiEquivWeightMicros: h.allocated_micros,
        tokenWeightMicros: h.allocated_micros,
        requestWeightMicros: h.allocated_micros,
        deltaTokVsApiMicros: 0 as number | null,
      }));
    }
    const events = getSyntheticEvents(syntheticSchedules);
    const baseFilter = syntheticSnapshot.filter;
    const byApi = computeAnalyticsSnapshot(events, { ...baseFilter, allocationMethodOverride: 'api_equivalent' }, syntheticSubscriptions);
    const byTok = computeAnalyticsSnapshot(events, { ...baseFilter, allocationMethodOverride: 'tokens' }, syntheticSubscriptions);
    const byReq = computeAnalyticsSnapshot(events, { ...baseFilter, allocationMethodOverride: 'requests' }, syntheticSubscriptions);

    return byApi.harnesses.map((h) => {
      const tokMatch = byTok.harnesses.find((x) => x.harness.id === h.harness.id);
      const reqMatch = byReq.harnesses.find((x) => x.harness.id === h.harness.id);
      const tokAlloc = tokMatch?.allocatedActualMicros ?? 0;
      return {
        harness: h.harness.displayName,
        currency: 'USD',
        mixed: false,
        currencyTotals: undefined as Record<string, { allocated_micros?: number }> | undefined,
        apiEquivWeightMicros: h.allocatedActualMicros as number | null,
        tokenWeightMicros: tokAlloc as number | null,
        requestWeightMicros: (reqMatch?.allocatedActualMicros ?? 0) as number | null,
        deltaTokVsApiMicros: (tokAlloc - h.allocatedActualMicros) as number | null,
      };
    });
  }, [dataMode, liveSummary, syntheticSnapshot.filter, syntheticSchedules, syntheticSubscriptions]);

  // P0 Fix: Use true calendar-accrued daily actual spend (NEVER divide period total across active traffic days!)
  const daily = useMemo(() => {
    if (dataMode === 'live') {
      if (liveSummary?.overview.mixed_currencies) return [];
      const ds = liveSummary?.daily_series ?? [];
      return ds.map((d) => ({
        dayKey: d.date,
        apiUsd: Math.round(d.api_equiv_micros / 10_000) / 100,
        actualUsd:
          d.actual_spend_micros != null ? Math.round(d.actual_spend_micros / 10_000) / 100 : null,
      }));
    }
    return syntheticSnapshot.dailySeries.map((d) => ({
      dayKey: d.dayKey,
      apiUsd: Math.round(d.apiEquivMicros / 10_000) / 100,
      actualUsd: Math.round(d.actualExpenditureMicros / 10_000) / 100,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const hasCalendarActual = useMemo(() => daily.some((d) => d.actualUsd !== null), [daily]);

  const kpis = useMemo(() => {
    if (dataMode === 'live') {
      const ov = liveSummary?.overview;
      const mixed = Boolean(ov?.mixed_currencies);
      const cur = ov?.currency ?? 'USD';
      const actual = ov?.actual_spend_micros ?? null;
      const totTok = ov?.total_tokens ?? 0;
      const okReqs = ov?.successful_requests ?? 0;
      return {
        currency: cur,
        mixed,
        monthlyForecastMicros: mixed ? null : actual,
        effPer1M: !mixed && actual != null && totTok > 0 ? Math.round((actual / totTok) * 1_000_000) : null,
        costPerOkReq: !mixed && actual != null && okReqs > 0 ? Math.round(actual / okReqs) : null,
        unpricedCount: ov?.unpriced_requests ?? 0,
      };
    }
    return {
      currency: 'USD',
      mixed: false,
      monthlyForecastMicros: syntheticSnapshot.overview.monthlyForecastMicros as number | null,
      effPer1M: syntheticSnapshot.overview.effectiveCostPer1MTokensMicros,
      costPerOkReq: syntheticSnapshot.overview.costPerSuccessRequestMicros,
      unpricedCount: syntheticSnapshot.reconciliation.unpricedRequestCount,
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const forecastChart = {
    series: {
      data: [
        { type: 'bar-x' as const, name: `Daily API-Equivalent (${kpis.currency})`, data: daily.map((d) => ({ x: d.dayKey, y: d.apiUsd })) },
        ...(hasCalendarActual
          ? [
              {
                type: 'line' as const,
                name: `Daily Calendar-Accrued Spend (${kpis.currency})`,
                data: daily.map((d) => ({ x: d.dayKey, y: d.actualUsd ?? 0 })),
              },
            ]
          : []),
      ],
    },
    xAxis: { type: 'category' as const, categories: daily.map((d) => d.dayKey) },
    legend: { enabled: true },
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Financial Analytics &amp; Allocation Sensitivity</Text>
        <Text variant="body-1" color="secondary">
          Compare API-Equivalent vs Token vs Request chargeback methodologies · Decimal-safe micro-USD precision
        </Text>
      </Flex>

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">WINDOW ACTUAL / RUN-RATE</Text>
          <Text variant="header-2" className="cpa-num">
            {kpis.mixed ? 'Mixed FX' : formatMicrosCurrency(kpis.monthlyForecastMicros, kpis.currency)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">EFFECTIVE $ / 1M TOKENS</Text>
          <Text variant="header-2" className="cpa-num">
            {kpis.effPer1M == null ? 'N/A' : formatMicrosCurrency(kpis.effPer1M, kpis.currency)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">COST PER SUCCESSFUL REQ</Text>
          <Text variant="header-2" className="cpa-num">
            {kpis.costPerOkReq == null ? 'N/A' : formatMicrosCurrency(kpis.costPerOkReq, kpis.currency)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">UNPRICED REQUESTS</Text>
          <Text variant="header-2" className="cpa-num">{kpis.unpricedCount}</Text>
          <Text variant="caption-2" color="secondary">Excluded from savings (never $0)</Text>
        </div>
      </div>

      <div className="cpa-panel">
        <Text variant="subheader-2">Daily Calendar-Accrued Spend vs API-Equivalent Value</Text>
        {kpis.mixed ? (
          <StateNotice
            kind="partial"
            title="Consolidated Daily Spend Chart Disabled for Mixed Currencies"
            description="Filter to a single provider or subscription currency to plot daily expenditure trends without mixing incompatible FX units."
          />
        ) : daily.length > 0 ? (
          <ConsoleChart
            data={forecastChart}
            height={240}
            ariaLabel="Daily calendar-accrued expenditure versus API-equivalent value"
          />
        ) : (
          <StateNotice kind="empty" title="No Priced Daily Spend Yet" description="Ingest usage events to visualize daily expenditure vs API-equivalent value." />
        )}
      </div>

      <div className="cpa-panel">
        <Text variant="subheader-2">
          {dataMode === 'live'
            ? 'Harness Chargeback Ledger (Change Allocation Method in Topbar)'
            : 'Allocation Method Sensitivity Matrix (Harness Chargeback)'}
        </Text>
        <ConsoleTable
          data={sensitivityRows}
          emptyMessage="No harness allocations in this window."
          columns={[
            { id: 'harness', name: 'Harness', accessorKey: 'harness' },
            {
              id: 'api',
              name: 'Active Allocation',
              cell: (r) =>
                r.mixed && r.currencyTotals ? (
                  <Flex gap="spacing-1" wrap="wrap">
                    {Object.entries(r.currencyTotals).map(([cur, vals]) => (
                      <Label key={cur} size="xs" theme="info">
                        {formatMicrosCurrency(vals.allocated_micros ?? 0, cur)}
                      </Label>
                    ))}
                  </Flex>
                ) : (
                  <span className="cpa-mono">{formatMicrosCurrency(r.apiEquivWeightMicros, r.currency)}</span>
                ),
            },
            ...(dataMode === 'synthetic'
              ? [
                  { id: 'tok', name: 'Token Weighted', cell: (r: typeof sensitivityRows[number]) => <span className="cpa-mono">{formatMicrosCurrency(r.tokenWeightMicros, r.currency)}</span> },
                  { id: 'req', name: 'Request Weighted', cell: (r: typeof sensitivityRows[number]) => <span className="cpa-mono">{formatMicrosCurrency(r.requestWeightMicros, r.currency)}</span> },
                  {
                    id: 'delta',
                    name: 'Delta (Token vs API-Equiv)',
                    cell: (r: typeof sensitivityRows[number]) => (
                      <Text variant="body-1" className="cpa-mono" color={(r.deltaTokVsApiMicros ?? 0) >= 0 ? 'warning' : 'positive'}>
                        {(r.deltaTokVsApiMicros ?? 0) >= 0 ? '+' : ''}{formatMicrosCurrency(r.deltaTokVsApiMicros, r.currency)}
                      </Text>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </div>
    </Flex>
  );
};

export const TokenAnalyticsScreen: React.FC = () => {
  const { dataMode, liveSummary, syntheticSnapshot } = useConsole();

  const buckets = useMemo(() => {
    if (dataMode === 'live') {
      const ov = liveSummary?.overview;
      const inU = ov?.input_uncached_tokens ?? 0;
      const cR = ov?.cache_read_tokens ?? 0;
      const cW = ov?.cache_write_tokens ?? 0;
      const outNR = ov?.output_non_reason_tokens ?? 0;
      const reas = ov?.reasoning_tokens ?? 0;
      const cachePct = inU + cR > 0 ? (cR / (inU + cR)) * 100 : 0;
      const series = (liveSummary?.daily_series ?? []).map((d) => ({
        dayKey: d.date,
        inU: Math.round((d.input_uncached_tokens ?? 0) / 1000),
        cR: Math.round((d.cache_read_tokens ?? d.cached_tokens) / 1000),
        cW: Math.round((d.cache_write_tokens ?? 0) / 1000),
        outNR: Math.round((d.output_non_reason_tokens ?? 0) / 1000),
        reas: Math.round(d.reasoning_tokens / 1000),
      }));
      return { inU, cR, cW, outNR, reas, cachePct, series };
    }
    const ov = syntheticSnapshot.overview;
    return {
      inU: ov.inputUncachedTokens,
      cR: ov.cacheReadTokens,
      cW: ov.cacheWrite5mTokens + ov.cacheWrite1hTokens,
      outNR: ov.outputNonReasonTokens,
      reas: ov.reasoningTokens,
      cachePct: ov.cacheEfficiencyPct,
      series: syntheticSnapshot.dailySeries.map((d) => ({
        dayKey: d.dayKey,
        inU: Math.round(d.inputUncachedTokens / 1000),
        cR: Math.round(d.cacheReadTokens / 1000),
        cW: Math.round(d.cacheWriteTokens / 1000),
        outNR: Math.round(d.outputNonReasonTokens / 1000),
        reas: Math.round(d.reasoningTokens / 1000),
      })),
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const tokenStackChart = {
    series: {
      data: [
        { type: 'bar-x' as const, stacking: 'normal' as const, name: 'Uncached Input', data: buckets.series.map((d) => ({ x: d.dayKey, y: d.inU })) },
        { type: 'bar-x' as const, stacking: 'normal' as const, name: 'Cache Read', data: buckets.series.map((d) => ({ x: d.dayKey, y: d.cR })) },
        { type: 'bar-x' as const, stacking: 'normal' as const, name: 'Cache Write', data: buckets.series.map((d) => ({ x: d.dayKey, y: d.cW })) },
        { type: 'bar-x' as const, stacking: 'normal' as const, name: 'Output (Non-Reasoning)', data: buckets.series.map((d) => ({ x: d.dayKey, y: d.outNR })) },
        { type: 'bar-x' as const, stacking: 'normal' as const, name: 'Reasoning', data: buckets.series.map((d) => ({ x: d.dayKey, y: d.reas })) },
      ],
    },
    xAxis: { type: 'category' as const, categories: buckets.series.map((d) => d.dayKey) },
    legend: { enabled: true },
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Canonical Token Analytics (Schema v2)</Text>
        <Text variant="body-1" color="secondary">
          Non-overlapping provider-normalized buckets: Claude independent · Gemini separate_reasoning · OpenAI/Codex subset
        </Text>
      </Flex>

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">UNCACHED INPUT</Text>
          <Text variant="header-2" className="cpa-num">{formatCompactNumber(buckets.inU)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">CACHE READ</Text>
          <Text variant="header-2" className="cpa-num">{formatCompactNumber(buckets.cR)}</Text>
          <Text variant="caption-2" color="positive">{formatPercent(buckets.cachePct)} cache hit rate</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">CACHE WRITE (5M + 1H)</Text>
          <Text variant="header-2" className="cpa-num">{formatCompactNumber(buckets.cW)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">OUTPUT (NON-REASONING)</Text>
          <Text variant="header-2" className="cpa-num">{formatCompactNumber(buckets.outNR)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">REASONING TOKENS</Text>
          <Text variant="header-2" className="cpa-num">{formatCompactNumber(buckets.reas)}</Text>
        </div>
      </div>

      <div className="cpa-panel">
        <Text variant="subheader-2">Daily Non-Overlapping Token Composition (Thousands)</Text>
        {buckets.series.length > 0 ? (
          <ConsoleChart data={tokenStackChart} height={280} />
        ) : (
          <StateNotice kind="empty" title="No Token Data Yet" description="Token composition charts populate as usage events are recorded." />
        )}
      </div>
    </Flex>
  );
};

export const ModelComparisonScreen: React.FC = () => {
  const { dataMode, liveSummary, syntheticSnapshot } = useConsole();

  const rows = useMemo(() => {
    if (dataMode === 'live') {
      return (liveSummary?.models ?? []).map((m) => ({
        modelId: m.model_id,
        provider: m.provider_id,
        requests: m.requests,
        substituted: 0,
        failurePct: m.requests > 0 ? (m.failed / m.requests) * 100 : 0,
        totalTokens: m.total_tokens,
        cacheHitPct: m.cache_hit_pct,
        p50: m.p50_latency_ms,
        p95: m.p95_latency_ms,
        apiEquivMicros: m.api_equiv_micros,
        isPriced: m.unpriced_requests === 0,
      }));
    }
    return syntheticSnapshot.models.map((m) => ({
      modelId: m.modelId,
      provider: m.providerName,
      requests: m.executedCount,
      substituted: m.substitutedCount,
      failurePct: m.failureRatePct,
      totalTokens: m.totalTokens,
      cacheHitPct: m.cacheEfficiencyPct,
      p50: m.p50LatencyMs,
      p95: m.p95LatencyMs,
      apiEquivMicros: m.apiEquivMicros,
      isPriced: m.isPriced,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Model Performance &amp; Cost Comparison</Text>
        <Text variant="body-1" color="secondary">
          Executed model latency percentiles, cache hit efficiency, model alias substitutions, and pricing coverage
        </Text>
      </Flex>
      <div className="cpa-panel">
        <ConsoleTable
          data={rows}
          emptyMessage="No model executions in selected window."
          columns={[
            { id: 'model', name: 'Executed Model', cell: (r) => <span className="cpa-mono">{r.modelId}</span> },
            { id: 'prov', name: 'Provider', accessorKey: 'provider' },
            { id: 'reqs', name: 'Executions', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
            { id: 'sub', name: 'Substituted', cell: (r) => <span className="cpa-mono">{r.substituted}</span> },
            { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.totalTokens)}</span> },
            { id: 'cache', name: 'Cache Hit', cell: (r) => <span className="cpa-mono">{formatPercent(r.cacheHitPct)}</span> },
            { id: 'lat', name: 'P50 / P95', cell: (r) => <span className="cpa-mono">{Math.round(r.p50)} / {Math.round(r.p95)}ms</span> },
            {
              id: 'fail',
              name: 'Fail %',
              cell: (r) => <Label theme={r.failurePct > 3 ? 'warning' : 'success'} size="xs">{formatPercent(r.failurePct)}</Label>,
            },
            {
              id: 'cost',
              name: 'API-Equiv',
              cell: (r) =>
                r.isPriced ? (
                  <span className="cpa-mono">{formatMicrosUsd(r.apiEquivMicros)}</span>
                ) : (
                  <Label theme="warning" size="xs">Unpriced</Label>
                ),
            },
          ]}
        />
      </div>
    </Flex>
  );
};

const REQUESTS_PAGE_SIZE = 50;

export const RequestExplorerScreen: React.FC = () => {
  const {
    dataMode,
    dateRange,
    providerId,
    subscriptionId,
    harnessId,
    projectId,
    analyticsClient,
    liveRequests,
    syntheticSnapshot,
    globalSearch,
    openLogForRequest,
    mgmtCaps,
    accessMode,
  } = useConsole();
  const [query, setQuery] = useState(globalSearch);
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [cursorStack, setCursorStack] = useState<string[]>(['']);
  const [nextCursor, setNextCursor] = useState<string>('');
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [cursorSupported, setCursorSupported] = useState<boolean>(false);
  const [snapshotMaxId, setSnapshotMaxId] = useState<number | undefined>(undefined);
  const [loadingPage, setLoadingPage] = useState(false);
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [serverRows, setServerRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [serverTotal, setServerTotal] = useState<number>(0);

  // Reset cursor stack & snapshot whenever filters or search change
  useEffect(() => {
    setPage(0);
    setCursorStack(['']);
    setNextCursor('');
    setHasMore(false);
    setCursorSupported(false);
    setSnapshotMaxId(undefined);
  }, [dataMode, dateRange, providerId, subscriptionId, harnessId, projectId, query, statusFilter]);

  // Escape closes forensic drawer
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected]);

  // UX-02.1 P1: Deterministic cursor + snapshot pagination with AbortController cancelling stale queries,
  // with automatic offset fallback for pre-UX-02.1 servers that omit next_cursor/has_more.
  useEffect(() => {
    if (dataMode !== 'live') {
      setServerRows(null);
      return;
    }
    const controller = new AbortController();
    setLoadingPage(true);
    const { startMs, endMs } = dateRangeToMs(dateRange);
    const activeCursor = cursorStack[page] ?? '';
    analyticsClient
      .listRequests(
        {
          startMs,
          endMs: endMs + 60_000,
          limit: REQUESTS_PAGE_SIZE,
          cursor: activeCursor || undefined,
          offset: !activeCursor && page > 0 ? page * REQUESTS_PAGE_SIZE : undefined,
          snapshotMaxId: page > 0 ? snapshotMaxId : undefined,
          query: query.trim() || undefined,
          status: statusFilter,
          providerId,
          subscriptionId,
          harnessId,
          projectId,
        },
        controller.signal
      )
      .then((res) => {
        if (!controller.signal.aborted) {
          setServerRows(res.events);
          setServerTotal(res.total);
          const supportsCursor = res.has_more !== undefined || res.next_cursor !== undefined;
          setCursorSupported(supportsCursor);
          setHasMore(Boolean(res.has_more));
          setNextCursor(res.next_cursor ?? '');
          if (page === 0 && res.snapshot_max_id) {
            setSnapshotMaxId(res.snapshot_max_id);
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setServerRows(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPage(false);
      });
    return () => {
      controller.abort();
    };
  }, [dataMode, dateRange, providerId, subscriptionId, harnessId, projectId, analyticsClient, query, statusFilter, page, cursorStack, snapshotMaxId]);

  const { pageRows, totalMatching } = useMemo(() => {
    if (dataMode === 'live') {
      const rows = serverRows ?? liveRequests;
      return { pageRows: rows, totalMatching: serverTotal || rows.length };
    }
    const q = (query || globalSearch).trim().toLowerCase();
    const matched = syntheticSnapshot.filteredEvents
      .filter((e) => {
        if (statusFilter === 'failed' && !e.failed) return false;
        if (statusFilter === 'rate_limited' && e.httpStatus !== 429) return false;
        if (statusFilter === 'unpriced' && e.pricingStatus !== 'unpriced_model') return false;
        if (!q) return true;
        return (
          e.requestId.toLowerCase().includes(q) ||
          e.executedModel.toLowerCase().includes(q) ||
          e.providerId.toLowerCase().includes(q) ||
          e.harnessId.toLowerCase().includes(q)
        );
      })
      .reverse();

    const start = page * REQUESTS_PAGE_SIZE;
    const slice = matched.slice(start, start + REQUESTS_PAGE_SIZE).map((e) => ({
      request_id: e.requestId,
      trace_id: e.traceId,
      requested_at_ms: e.requestedAtMs,
      collection_source: e.collectionSource,
      provider_id: e.providerId,
      executed_model: e.executedModel,
      requested_alias: e.requestedAlias,
      is_substituted: e.isSubstituted,
      harness_id: e.harnessId,
      project_id: e.projectId,
      attribution_status: e.attributionStatus,
      latency_ms: e.latencyMs,
      ttft_ms: e.ttftMs,
      failed: e.failed,
      http_status: e.httpStatus,
      failure_category: e.failureCategory,
      input_uncached_tokens: e.inputUncachedTokens,
      cache_read_tokens: e.cacheReadTokens,
      output_non_reason_tokens: e.outputNonReasonTokens,
      reasoning_tokens: e.reasoningTokens,
      total_tokens: e.totalTokens,
      pricing_status: e.pricingStatus,
      api_equiv_micros: e.apiEquivMicros,
      safe_headers: e.safeHeaders,
    }));
    return { pageRows: slice, totalMatching: matched.length };
  }, [dataMode, serverRows, serverTotal, liveRequests, syntheticSnapshot.filteredEvents, query, globalSearch, statusFilter, page]);

  const totalPages = Math.max(1, Math.ceil(totalMatching / REQUESTS_PAGE_SIZE));
  const rangeStart = totalMatching === 0 ? 0 : page * REQUESTS_PAGE_SIZE + 1;
  const rangeEnd = Math.min(totalMatching, page * REQUESTS_PAGE_SIZE + pageRows.length);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Request Explorer</Text>
          <Text variant="body-1" color="secondary">
            Zero-prompt, zero-secret metadata forensics · {formatCompactNumber(totalMatching)} matching requests · Click any row for forensic detail
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <TextInput
            placeholder="Filter by request ID, model, harness..."
            value={query}
            onUpdate={setQuery}
            style={{ width: 260, maxWidth: '100%' }}
          />
          <Select
            value={[statusFilter]}
            onUpdate={(v) => setStatusFilter(v[0] ?? 'all')}
            options={[
              { value: 'all', content: 'All Outcomes' },
              { value: 'failed', content: 'Failed Only' },
              { value: 'rate_limited', content: 'HTTP 429 Rate Limited' },
              { value: 'unpriced', content: 'Unpriced Model' },
            ]}
          />
        </Flex>
      </Flex>

      <div className="cpa-panel">
        <ConsoleTable
          data={pageRows}
          loading={loadingPage && pageRows.length === 0}
          onRowClick={(row) => setSelected(row)}
          emptyMessage="No requests match your current filter."
          columns={[
            {
              id: 'ts',
              name: 'Timestamp',
              cell: (r) => <span className="cpa-mono">{new Date(Number(r.requested_at_ms ?? 0)).toLocaleString()}</span>,
            },
            { id: 'req', name: 'Request ID', cell: (r) => <span className="cpa-mono">{String(r.request_id ?? '').slice(0, 14)}</span> },
            { id: 'prov', name: 'Provider', cell: (r) => String(r.provider_id ?? '') },
            { id: 'model', name: 'Model', cell: (r) => <span className="cpa-mono">{String(r.executed_model ?? '')}</span> },
            { id: 'harness', name: 'Harness', cell: (r) => String(r.harness_id || 'unattributed') },
            {
              id: 'status',
              name: 'Status',
              cell: (r) => (
                <Label theme={r.failed ? 'danger' : 'success'} size="xs">
                  {String(r.http_status ?? (r.failed ? 500 : 200))}
                </Label>
              ),
            },
            { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(Number(r.total_tokens ?? 0))}</span> },
            { id: 'lat', name: 'Latency', cell: (r) => <span className="cpa-mono">{Number(r.latency_ms ?? 0)}ms</span> },
            {
              id: 'cost',
              name: 'API-Equiv',
              cell: (r) =>
                r.api_equiv_micros == null ? (
                  <Label theme="warning" size="xs">Unpriced</Label>
                ) : (
                  <span className="cpa-mono">{formatMicrosUsd(Number(r.api_equiv_micros))}</span>
                ),
            },
          ]}
        />
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2" className="cpa-pagination-bar">
          <Text variant="caption-2" color="secondary" className="cpa-mono">
            Showing {rangeStart}–{rangeEnd} of {totalMatching} (Page {page + 1} of {totalPages})
          </Text>
          <Flex alignItems="center" gap="spacing-2">
            <Button
              view="outlined"
              size="s"
              disabled={page <= 0 || loadingPage}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              <Icon data={ChevronLeft} size={14} />
              Previous
            </Button>
            <Button
              view="outlined"
              size="s"
              disabled={(dataMode === 'live' && cursorSupported ? !hasMore : page + 1 >= totalPages) || loadingPage}
              onClick={() => {
                if (dataMode === 'live' && cursorSupported) {
                  if (!nextCursor) return;
                  setCursorStack((prev) => {
                    const next = prev.slice(0, page + 1);
                    next.push(nextCursor);
                    return next;
                  });
                }
                setPage((p) => p + 1);
              }}
            >
              Next
              <Icon data={ChevronRight} size={14} />
            </Button>
          </Flex>
        </Flex>
      </div>

      {selected && (
        <div
          className="cpa-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Request forensic detail"
          onClick={() => setSelected(null)}
        >
          <div className="cpa-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="cpa-drawer-header">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Request Forensic Detail</Text>
                <Text variant="caption-2" className="cpa-mono" color="secondary">{String(selected.request_id ?? '')}</Text>
              </Flex>
              <Flex alignItems="center" gap="spacing-1">
                {Boolean(selected.request_id) && accessMode !== 'analytics_only' && mgmtCaps && (
                  <Button
                    view="outlined"
                    size="xs"
                    onClick={() => {
                      const reqId = String(selected.request_id ?? '');
                      setSelected(null);
                      openLogForRequest(reqId);
                    }}
                  >
                    Inspect Proxy Log
                  </Button>
                )}
                <Button view="flat" size="s" onClick={() => setSelected(null)} aria-label="Close drawer">
                  <Icon data={Xmark} size={16} />
                </Button>
              </Flex>
            </div>
            <div className="cpa-drawer-body">
              <div className="cpa-kv-grid">
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Provider / Model</Text>
                  <Text variant="body-1" className="cpa-mono">{String(selected.provider_id)} / {String(selected.executed_model)}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Attribution</Text>
                  <Label theme={selected.attribution_status === 'explicit' ? 'success' : 'warning'} size="xs">
                    {String(selected.harness_id || 'unattributed')} ({String(selected.attribution_status ?? 'unattributed')})
                  </Label>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Latency / TTFT</Text>
                  <Text variant="body-1" className="cpa-mono">
                    {Number(selected.latency_ms ?? 0)}ms / {selected.ttft_ms == null ? 'N/A' : `${selected.ttft_ms}ms`}
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Pricing Status &amp; Provenance</Text>
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    <Label theme={selected.pricing_status === 'priced' ? 'success' : 'warning'} size="xs">
                      {String(selected.pricing_status ?? 'unpriced')}
                    </Label>
                    {Boolean(selected.pricing_source) && (
                      <Label theme="info" size="xs">
                        {String(selected.pricing_source)}
                        {selected.pricing_schedule_version ? ` v${String(selected.pricing_schedule_version)}` : ''}
                      </Label>
                    )}
                  </Flex>
                  {Boolean(selected.pricing_match_reason) && (
                    <Text variant="caption-2" color="secondary">
                      Match: {String(selected.pricing_match_reason)}
                      {selected.pricing_validated_at_ms
                        ? ` · Validated ${new Date(Number(selected.pricing_validated_at_ms)).toLocaleDateString()}`
                        : ''}
                    </Text>
                  )}
                  {Boolean(selected.pricing_restated_at_ms) && (
                    <Text variant="caption-2" color="warning">
                      Restated {new Date(Number(selected.pricing_restated_at_ms)).toLocaleString()}
                      {selected.pricing_restatement_reason ? ` (${String(selected.pricing_restatement_reason)})` : ''}
                    </Text>
                  )}
                </div>
              </div>

              <div className="cpa-panel">
                <Text variant="subheader-1">Canonical v2 Token Breakdown</Text>
                <div className="cpa-kv-grid">
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Uncached Input</Text>
                    <Text variant="body-1" className="cpa-mono">{formatCompactNumber(Number(selected.input_uncached_tokens ?? 0))}</Text>
                  </div>
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Cache Read</Text>
                    <Text variant="body-1" className="cpa-mono">{formatCompactNumber(Number(selected.cache_read_tokens ?? 0))}</Text>
                  </div>
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Output (Non-Reason)</Text>
                    <Text variant="body-1" className="cpa-mono">{formatCompactNumber(Number(selected.output_non_reason_tokens ?? 0))}</Text>
                  </div>
                  <div className="cpa-kv-item">
                    <Text variant="caption-2" color="secondary">Reasoning</Text>
                    <Text variant="body-1" className="cpa-mono">{formatCompactNumber(Number(selected.reasoning_tokens ?? 0))}</Text>
                  </div>
                </div>
              </div>

              <div className="cpa-panel">
                <Text variant="subheader-1">Safe Allowlisted Upstream Headers</Text>
                <Text variant="caption-2" color="secondary">
                  Prompts, completions, raw API keys, and Authorization headers are stripped prior to storage.
                </Text>
                <pre className="cpa-mono" style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap' }}>
                  {JSON.stringify(selected.safe_headers ?? {}, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </Flex>
  );
};
