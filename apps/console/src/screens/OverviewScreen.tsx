import React, { useMemo } from 'react';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Text,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  CircleCheck,
  CircleDollar,
  Pulse,
  TriangleExclamation,
} from '@gravity-ui/icons';
import { ConsoleChart, ConsoleTable, ProvenanceLabel, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import { SubscriptionHarnessMatrix } from '../components/SubscriptionHarnessMatrix';
import { useConsole, type OverviewLens } from '../state/consoleStore';

function renderCurrencyCell(
  mixed: boolean | undefined,
  singleMicros: number | null | undefined,
  currency: string | undefined,
  currencyTotals: Record<string, { allocated_micros?: number; api_equiv_micros?: number; net_savings_micros?: number }> | undefined,
  field: 'allocated_micros' | 'api_equiv_micros' | 'net_savings_micros'
): React.ReactNode {
  if (mixed && currencyTotals && Object.keys(currencyTotals).length > 0) {
    return (
      <Flex gap="spacing-1" wrap="wrap">
        {Object.entries(currencyTotals).map(([cur, vals]) => (
          <Label key={cur} size="xs" theme="info">
            {formatMicrosCurrency(vals[field] ?? 0, cur)}
          </Label>
        ))}
      </Flex>
    );
  }
  if (singleMicros == null) return <span className="cpa-mono">—</span>;
  return <span className="cpa-mono">{formatMicrosCurrency(singleMicros, currency ?? 'USD')}</span>;
}

export const OverviewScreen: React.FC = () => {
  const {
    dataMode,
    accessMode,
    overviewLens,
    setOverviewLens,
    syntheticSnapshot,
    liveSummary,
    liveRequests,
    liveHealth,
    liveLoading,
    liveError,
    liveStale,
    liveLastUpdatedAt,
    refreshLive,
    setDataMode,
    openSubscription,
    openHarness,
    setRoute,
  } = useConsole();

  const hasManagement = accessMode === 'full' || accessMode === 'management_only' || accessMode === 'demo';

  const metrics = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      const ov = liveSummary.overview;
      const errRate = ov.total_requests > 0 ? (ov.failed_requests / ov.total_requests) * 100 : 0;
      return {
        totalRequests: ov.total_requests,
        failedRequests: ov.failed_requests,
        rateLimited: ov.rate_limited_requests,
        errorRatePct: errRate,
        totalTokens: ov.total_tokens,
        cachedTokens: ov.cache_read_tokens,
        reasoningTokens: ov.reasoning_tokens,
        actualSpendMicros: ov.actual_spend_micros,
        confirmedSpendMicros: ov.confirmed_spend_micros ?? null,
        configuredRecurringMicros: ov.configured_recurring_micros ?? null,
        meteredPaygMicros: ov.estimated_payg_micros ?? ov.metered_payg_micros ?? null,
        apiEquivMicros: ov.api_equiv_micros,
        netSavingsMicros: ov.net_savings_micros,
        avgLatencyMs: ov.p50_latency_ms,
        p95LatencyMs: ov.p95_latency_ms,
        pricingCoveragePct: ov.pricing_coverage_pct,
        attributionCoveragePct: ov.attribution_coverage_pct,
        completenessPct:
          ov.collection_completeness_pct !== undefined
            ? ov.collection_completeness_pct
            : liveHealth?.collection_completeness_pct ?? null,
        financialReportingStatus:
          ov.financial_reporting_status ?? liveHealth?.financial_reporting_status ?? 'unknown',
        allocationStatus: liveSummary.window?.allocation_status ?? 'provisional',
        currency: ov.currency ?? 'USD',
        mixedCurrencies: Boolean(ov.mixed_currencies),
        currencyTotals: liveSummary.currency_totals ?? {},
        reconciled: liveSummary.reconciliation.reconciled,
        residualMicros: liveSummary.reconciliation.residual_micros,
        underutilizedSubs: liveSummary.subscriptions.filter((s) => s.underutilized).map((s) => ({
          id: s.id,
          name: s.name,
          currency: s.currency ?? 'USD',
          actualMicros: s.prorated_fee_micros,
          apiEquivMicros: s.api_equiv_micros,
          netSavingsMicros: s.net_savings_micros,
          breakEvenRatio: s.break_even_ratio,
        })),
      };
    }
    const ov = syntheticSnapshot.overview;
    return {
      totalRequests: ov.totalRequests,
      failedRequests: ov.failedRequests,
      rateLimited: ov.rateLimitRequests,
      errorRatePct: ov.errorRatePct,
      totalTokens: ov.totalTokens,
      cachedTokens: ov.cacheReadTokens,
      reasoningTokens: ov.reasoningTokens,
      actualSpendMicros: ov.actualExpenditureMicros as number | null,
      confirmedSpendMicros: 0 as number | null,
      configuredRecurringMicros: ov.actualExpenditureMicros as number | null,
      meteredPaygMicros: 0 as number | null,
      apiEquivMicros: ov.apiEquivMicros as number | null,
      netSavingsMicros: ov.estimatedSavingsMicros as number | null,
      avgLatencyMs: ov.avgLatencyMs,
      p95LatencyMs: ov.p95LatencyMs,
      pricingCoveragePct: ov.pricingCoveragePct,
      attributionCoveragePct: ov.attributionCoveragePct,
      completenessPct: 100 as number | null,
      financialReportingStatus: 'complete' as const,
      allocationStatus: 'finalised' as const,
      currency: 'USD',
      mixedCurrencies: false,
      currencyTotals: {} as Record<string, { actual_spend_micros?: number; api_equiv_micros?: number; net_savings_micros?: number }>,
      reconciled: syntheticSnapshot.reconciliation.reconciled,
      residualMicros: syntheticSnapshot.reconciliation.residualMicros as number | null,
      underutilizedSubs: syntheticSnapshot.subscriptions
        .filter((s) => s.underutilized)
        .map((s) => ({
          id: s.subscription.id,
          name: s.subscription.name,
          currency: s.subscription.currency ?? 'USD',
          actualMicros: s.actualExpenditureMicros,
          apiEquivMicros: s.apiEquivMicros,
          netSavingsMicros: s.savingsMicros,
          breakEvenRatio: s.breakEvenRatio ?? 0,
        })),
    };
  }, [dataMode, liveSummary, liveHealth, syntheticSnapshot]);

  // Calendar-accurate daily series (NEVER distributes period spend across active-only traffic days!)
  const dailyData = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      return liveSummary.daily_series.map((d) => ({
        date: d.date,
        requests: d.requests,
        rateLimited: d.rate_limited,
        apiEquivUsd: d.api_equiv_micros / 1_000_000,
        actualSpendMicros: d.actual_spend_micros ?? null,
      }));
    }
    return syntheticSnapshot.dailySeries.map((d) => ({
      date: d.dayKey,
      requests: d.requests,
      rateLimited: d.rateLimitRequests,
      apiEquivUsd: d.apiEquivMicros / 1_000_000,
      actualSpendMicros: d.actualExpenditureMicros as number | null,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const hasTrafficSeries = useMemo(
    () => dailyData.some((d) => d.requests > 0 || d.rateLimited > 0),
    [dailyData]
  );

  // Cumulative chart built strictly from true calendar daily accrual (null when mixed currencies!)
  const cumulativeSeries = useMemo(() => {
    if (metrics.mixedCurrencies || dailyData.length === 0) return [];
    const hasCalendarActual = dailyData.some((d) => d.actualSpendMicros !== null);
    let cumApi = 0;
    let cumActual = 0;
    return dailyData.map((d) => {
      cumApi += d.apiEquivUsd;
      if (d.actualSpendMicros !== null) {
        cumActual += d.actualSpendMicros / 1_000_000;
      }
      return {
        date: d.date,
        cumApi: Math.round(cumApi * 100) / 100,
        cumActual: hasCalendarActual ? Math.round(cumActual * 100) / 100 : null,
      };
    });
  }, [dailyData, metrics.mixedCurrencies]);

  const hasCalendarActualLine = useMemo(
    () => cumulativeSeries.some((d) => d.cumActual !== null),
    [cumulativeSeries]
  );

  // P1 Fix: Rank ALL subscriptions by highest quota pressure BEFORE slicing top 5!
  const rankedQuotas = useMemo(() => {
    if (dataMode === 'synthetic') {
      const all = syntheticSnapshot.subscriptions.map((s) => ({
        id: s.subscription.id,
        name: s.subscription.name,
        pct: s.highestQuotaPct,
        provenance: s.highestQuotaProvenance,
      }));
      all.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1));
      return {
        items: all.slice(0, 5),
        totalCount: all.length,
        constrained: all.filter((q) => (q.pct ?? 0) >= 85),
        hasAnyQuotaData: all.some((q) => q.pct !== null),
      };
    }
    const subs = liveSummary?.subscriptions ?? [];
    const all = subs.map((s) => {
      const top = [...(s.quota_snapshots ?? [])].sort(
        (a, b) => (b.utilization_pct ?? -1) - (a.utilization_pct ?? -1)
      )[0];
      return {
        id: s.id,
        name: s.name,
        pct: top?.utilization_pct ?? null,
        provenance: (top?.provenance ?? 'unknown') as
          | 'provider_reported'
          | 'local_count'
          | 'estimated'
          | 'unknown',
      };
    });
    all.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1));
    return {
      items: all.slice(0, 5),
      totalCount: all.length,
      constrained: all.filter((q) => (q.pct ?? 0) >= 85),
      hasAnyQuotaData: all.some((q) => q.pct !== null),
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const providerRows = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      if (liveSummary.providers && liveSummary.providers.length > 0) {
        return liveSummary.providers.map((p) => ({
          provider: p.provider_id,
          requests: p.requests,
          failed: p.failed,
          tokens: p.total_tokens,
          apiEquivMicros: p.api_equiv_micros,
          p95: p.p95_latency_ms,
        }));
      }
    }
    const map = new Map<string, { provider: string; requests: number; failed: number; tokens: number; apiEquivMicros: number; p95: number }>();
    if (dataMode === 'live' && liveSummary) {
      for (const m of liveSummary.models) {
        const cur = map.get(m.provider_id) ?? { provider: m.provider_id, requests: 0, failed: 0, tokens: 0, apiEquivMicros: 0, p95: 0 };
        cur.requests += m.requests;
        cur.failed += m.failed;
        cur.tokens += m.total_tokens;
        cur.apiEquivMicros += m.api_equiv_micros;
        cur.p95 = Math.max(cur.p95, m.p95_latency_ms);
        map.set(m.provider_id, cur);
      }
    } else {
      for (const m of syntheticSnapshot.models) {
        const cur = map.get(m.providerName) ?? { provider: m.providerName, requests: 0, failed: 0, tokens: 0, apiEquivMicros: 0, p95: 0 };
        cur.requests += m.executedCount;
        cur.failed += m.failedCount;
        cur.tokens += m.totalTokens;
        cur.apiEquivMicros += m.apiEquivMicros;
        cur.p95 = Math.max(cur.p95, m.p95LatencyMs);
        map.set(m.providerName, cur);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.tokens - a.tokens);
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const recentActivityRows = useMemo(() => {
    if (dataMode === 'live') {
      return liveRequests.slice(0, 6).map((r, i) => ({
        id: String(r.request_id ?? i),
        ts: Number(r.requested_at_ms ?? 0),
        provider: String(r.provider_id ?? ''),
        model: String(r.executed_model ?? ''),
        harness: String(r.harness_id || 'unattributed'),
        failed: Boolean(r.failed),
        status: Number(r.http_status ?? (r.failed ? 500 : 200)),
        tokens: Number(r.total_tokens ?? 0),
        latencyMs: Number(r.latency_ms ?? 0),
      }));
    }
    return syntheticSnapshot.filteredEvents
      .slice(-6)
      .reverse()
      .map((e) => ({
        id: e.requestId,
        ts: e.requestedAtMs,
        provider: e.providerId,
        model: e.executedModel,
        harness: e.harnessId,
        failed: e.failed,
        status: e.httpStatus,
        tokens: e.totalTokens,
        latencyMs: e.latencyMs,
      }));
  }, [dataMode, liveRequests, syntheticSnapshot]);

  const harnessSummaryRows = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      return liveSummary.harnesses.map((h) => ({
        id: h.harness_id,
        name: h.harness_id,
        currency: h.currency ?? 'USD',
        mixed: Boolean(h.mixed_currencies),
        currencyTotals: h.currency_totals,
        requests: h.requests,
        tokens: h.total_tokens,
        allocatedMicros: h.allocated_micros,
        apiEquivMicros: h.api_equiv_micros,
        sharePct: h.share_basis_points != null ? h.share_basis_points / 100 : null,
      }));
    }
    const totAlloc = syntheticSnapshot.harnesses.reduce((a, b) => a + b.allocatedActualMicros, 0);
    return syntheticSnapshot.harnesses.map((h) => ({
      id: h.harness.id,
      name: h.harness.displayName,
      currency: 'USD',
      mixed: false,
      currencyTotals: undefined,
      requests: h.requests,
      tokens: h.totalTokens,
      allocatedMicros: h.allocatedActualMicros as number | null,
      apiEquivMicros: h.apiEquivMicros as number | null,
      sharePct: totAlloc > 0 ? (h.allocatedActualMicros / totAlloc) * 100 : 0,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const subScorecardRows =
    dataMode === 'live' && liveSummary
      ? liveSummary.subscriptions.map((s) => ({
          id: s.id,
          name: s.name,
          plan: s.plan_name,
          currency: s.currency ?? 'USD',
          actualMicros: s.prorated_fee_micros,
          apiEquivMicros: s.api_equiv_micros,
          netSavingsMicros: s.net_savings_micros,
          breakEvenRatio: s.break_even_ratio,
          underutilized: s.underutilized,
        }))
      : syntheticSnapshot.subscriptions.map((s) => ({
          id: s.subscription.id,
          name: s.subscription.name,
          plan: s.subscription.planName,
          currency: s.subscription.currency ?? 'USD',
          actualMicros: s.actualExpenditureMicros,
          apiEquivMicros: s.apiEquivMicros,
          netSavingsMicros: s.savingsMicros,
          breakEvenRatio: s.breakEvenRatio ?? 0,
          underutilized: s.underutilized,
        }));

  // Unified, deduplicated Needs Attention items shared across BOTH Operations and Costs views
  const attentionItems = useMemo(() => {
    const items: Array<{
      id: string;
      theme: 'danger' | 'warning' | 'info';
      title: string;
      message: string;
      actionLabel?: string;
      onAction?: () => void;
    }> = [];

    if (metrics.financialReportingStatus === 'incomplete') {
      items.push({
        id: 'telemetry-incomplete',
        theme: 'danger',
        title: `Financial Reporting Status: INCOMPLETE (${metrics.completenessPct == null ? 'unknown' : `${metrics.completenessPct.toFixed(2)}%`} persisted completeness)`,
        message: 'One or more telemetry collectors dropped or rejected events. Reported spend allocations reflect only captured traffic.',
        actionLabel: hasManagement ? 'Inspect Collector Health' : undefined,
        onAction: hasManagement ? () => setRoute('plugins') : undefined,
      });
    } else if (
      metrics.financialReportingStatus === 'unknown' ||
      metrics.financialReportingStatus === 'stale' ||
      metrics.financialReportingStatus === 'migrating'
    ) {
      items.push({
        id: `telemetry-${metrics.financialReportingStatus}`,
        theme: 'warning',
        title: `Collection Telemetry Status: ${metrics.financialReportingStatus.toUpperCase()}`,
        message:
          metrics.financialReportingStatus === 'migrating'
            ? 'Historical hourly rollup backfill is in progress. Totals will reconcile once migration completes.'
            : metrics.financialReportingStatus === 'stale'
            ? 'No collector heartbeat received in the last 2 minutes. Verify the Usage Observer plugin or queue collector is running.'
            : 'No telemetry collector heartbeat has been recorded yet. Completeness cannot be verified until a collector connects.',
        actionLabel: hasManagement ? 'Inspect Collector Health' : undefined,
        onAction: hasManagement ? () => setRoute('plugins') : undefined,
      });
    }

    if (metrics.mixedCurrencies) {
      items.push({
        id: 'mixed-currencies',
        theme: 'warning',
        title: 'Multiple Billing Currencies Active — Consolidated USD Sum Disabled',
        message: `Active subscriptions span multiple currencies: ${Object.entries(metrics.currencyTotals)
          .map(([cur, vals]) => formatMicrosCurrency(vals.actual_spend_micros ?? 0, cur))
          .join(' · ')}. Amounts remain isolated per currency without implicit FX conversion.`,
      });
    }

    if (metrics.pricingCoveragePct < 100) {
      items.push({
        id: 'pricing-coverage',
        theme: 'warning',
        title: `Pricing coverage is ${formatPercent(metrics.pricingCoveragePct)} — unpriced models excluded (never coerced to $0)`,
        message: 'Attach a pricing schedule override to automatically re-price historical requests.',
        actionLabel: 'Configure Pricing',
        onAction: () => setRoute('pricing'),
      });
    }

    for (const q of rankedQuotas.constrained.slice(0, 2)) {
      items.push({
        id: `quota-${q.id}`,
        theme: 'danger',
        title: `Quota pressure on ${q.name}: ${Math.round(q.pct ?? 0)}% used`,
        message: 'This subscription is approaching its reported limit and may trigger upstream HTTP 429 rate limits.',
        actionLabel: 'Inspect Seat',
        onAction: () => openSubscription(q.id),
      });
    }

    for (const s of metrics.underutilizedSubs.slice(0, 2)) {
      items.push({
        id: `underutil-${s.id}`,
        theme: 'info',
        title: `Underused subscription: ${s.name} (${(s.breakEvenRatio * 100).toFixed(0)}% break-even)`,
        message: `${formatMicrosCurrency(s.apiEquivMicros, s.currency)} API-equivalent value against ${formatMicrosCurrency(s.actualMicros, s.currency)} period expenditure.`,
        actionLabel: 'Inspect Seat',
        onAction: () => openSubscription(s.id),
      });
    }

    return items;
  }, [metrics, rankedQuotas.constrained, hasManagement, setRoute, openSubscription]);

  if (dataMode === 'live' && liveLoading && !liveSummary) {
    return <StateNotice kind="loading" title="Loading Live Telemetry" description="Fetching reconciled metrics from the independent Analytics Service..." />;
  }
  if (dataMode === 'live' && liveError && !liveSummary) {
    return (
      <StateNotice
        kind="error"
        title="Analytics Service Unreachable"
        description={liveError}
        actionLabel="Retry Connection"
        onAction={() => void refreshLive()}
        secondaryActionLabel="Switch to Synthetic Preview"
        onSecondaryAction={() => setDataMode('synthetic')}
      />
    );
  }

  const trafficChartData = {
    series: {
      data: [
        {
          type: 'bar-x' as const,
          name: 'Requests',
          data: dailyData.map((d) => ({ x: d.date, y: d.requests })),
        },
        {
          type: 'line' as const,
          name: 'HTTP 429 Rate Limits',
          data: dailyData.map((d) => ({ x: d.date, y: d.rateLimited })),
        },
      ],
    },
    xAxis: { type: 'category' as const, categories: dailyData.map((d) => d.date) },
    legend: { enabled: true },
  };

  const breakEvenChartData = {
    series: {
      data: [
        {
          type: 'area' as const,
          name: `Cumulative API-Equivalent (${metrics.currency})`,
          data: cumulativeSeries.map((d) => ({ x: d.date, y: d.cumApi })),
        },
        ...(hasCalendarActualLine
          ? [
              {
                type: 'line' as const,
                name: `Cumulative Calendar-Accrued Spend (${metrics.currency})`,
                data: cumulativeSeries.map((d) => ({ x: d.date, y: d.cumActual ?? 0 })),
              },
            ]
          : []),
      ],
    },
    xAxis: { type: 'category' as const, categories: cumulativeSeries.map((d) => d.date) },
    legend: { enabled: true },
  };

  return (
    <Flex direction="column" gap="spacing-3">
      {/* Unified Overview Header + Operations / Costs View Switch + Freshness Indicator */}
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">
            {overviewLens === 'operations'
              ? 'Operations Overview — Proxy Fleet & Reliability'
              : 'FinOps Overview — Costs & Subscription Intelligence'}
          </Text>
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Text variant="body-1" color="secondary">
              {dataMode === 'live'
                ? `Live telemetry (${liveHealth?.total_events ?? metrics.totalRequests} stored events)`
                : '92-day synthetic dataset · Reconciled micro-USD preview'}
            </Text>
            {dataMode === 'live' && (
              <Label size="xs" theme={liveStale ? 'warning' : 'success'}>
                {liveStale
                  ? 'Stale snapshot'
                  : liveLastUpdatedAt
                  ? `Updated ${new Date(liveLastUpdatedAt).toLocaleTimeString()}`
                  : 'Connected'}
              </Label>
            )}
          </Flex>
        </Flex>

        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {dataMode === 'live' && (
            <Button
              view="outlined"
              size="m"
              loading={liveLoading}
              onClick={() => void refreshLive()}
              aria-label="Refresh telemetry"
            >
              <Icon data={ArrowsRotateLeft} size={14} />
              Refresh
            </Button>
          )}
          <SegmentedRadioGroup
            size="m"
            value={overviewLens}
            onUpdate={(v) => setOverviewLens(v as OverviewLens)}
          >
            <SegmentedRadioGroup.Option value="operations">
              <Flex alignItems="center" gap="spacing-1">
                <Icon data={Pulse} size={14} />
                <span>Operations</span>
              </Flex>
            </SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="finops">
              <Flex alignItems="center" gap="spacing-1">
                <Icon data={CircleDollar} size={14} />
                <span>Costs</span>
              </Flex>
            </SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
        </Flex>
      </Flex>

      {/* Shared Actionable "Needs Attention" Section */}
      {attentionItems.length > 0 && (
        <section aria-label="Needs attention" className="cpa-attention-list">
          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
            <Text variant="subheader-1">Needs attention</Text>
            <Label size="xs" theme="warning">{attentionItems.length} item{attentionItems.length === 1 ? '' : 's'}</Label>
          </Flex>
          <Flex direction="column" gap="spacing-2">
            {attentionItems.map((item) => (
              <Alert
                key={item.id}
                theme={item.theme}
                layout="horizontal"
                title={item.title}
                message={item.message}
                actions={
                  item.actionLabel && item.onAction ? (
                    <Alert.Action onClick={item.onAction}>{item.actionLabel}</Alert.Action>
                  ) : undefined
                }
              />
            ))}
          </Flex>
        </section>
      )}

      {overviewLens === 'operations' ? (
        <>
          <div className="cpa-metric-strip">
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">REQUESTS &amp; TOKENS</Text>
              <Text variant="header-2" className="cpa-num">{formatCompactNumber(metrics.totalRequests)}</Text>
              <Text variant="caption-2" color="secondary">
                {formatCompactNumber(metrics.totalTokens)} total tokens
              </Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">FAILURE RATE &amp; 429S</Text>
              <Text variant="header-2" className="cpa-num">{formatPercent(metrics.errorRatePct)}</Text>
              <Text variant="caption-2" color={metrics.rateLimited > 0 ? 'warning' : 'positive'}>
                {metrics.failedRequests} failed · {metrics.rateLimited} HTTP 429
              </Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">
                {dataMode === 'live' ? 'LATENCY (P50 / P95)' : 'LATENCY (AVG / P95)'}
              </Text>
              <Text variant="header-2" className="cpa-num">
                {Math.round(metrics.avgLatencyMs)}ms / {Math.round(metrics.p95LatencyMs)}ms
              </Text>
              <Text variant="caption-2" color="secondary">Observed completion latency</Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">ATTRIBUTION COVERAGE</Text>
              <Text variant="header-2" className="cpa-num">{formatPercent(metrics.attributionCoveragePct)}</Text>
              <Text variant="caption-2" color="secondary">HMAC client key mapped</Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">COLLECTION HEALTH</Text>
              <Flex alignItems="center" gap="spacing-1">
                <Label
                  theme={
                    metrics.financialReportingStatus === 'incomplete'
                      ? 'danger'
                      : metrics.financialReportingStatus === 'complete'
                      ? 'success'
                      : 'warning'
                  }
                  size="xs"
                  icon={<Icon data={metrics.financialReportingStatus === 'complete' ? CircleCheck : TriangleExclamation} size={12} />}
                >
                  {metrics.financialReportingStatus.toUpperCase()}
                  {metrics.completenessPct != null ? ` · ${metrics.completenessPct.toFixed(2)}%` : ''}
                </Label>
              </Flex>
              <Text variant="caption-2" color="secondary">
                {dataMode === 'live'
                  ? `DB: ${liveHealth?.db_driver ?? 'sqlite'} · ${liveHealth?.collectors?.reduce((a, c) => a + c.events_dropped, 0) ?? 0} dropped`
                  : 'Buffer 1.2% · 0 dropped'}
              </Text>
            </div>
          </div>

          <div className="cpa-grid-2">
            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Traffic Trends &amp; HTTP 429 Rate Limits</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('live')}>Open Live Stream</Button>
              </div>
              {hasTrafficSeries ? (
                <ConsoleChart
                  data={trafficChartData}
                  height={240}
                  ariaLabel="Daily request volume and HTTP 429 rate-limit trend chart"
                />
              ) : metrics.totalRequests > 0 ? (
                <StateNotice
                  kind="partial"
                  title={`Daily breakdown unavailable for ${formatCompactNumber(metrics.totalRequests)} recorded requests`}
                  description="Aggregate request totals are available for this window, but per-day traffic series points were not returned."
                  actionLabel="Open Request Explorer"
                  onAction={() => setRoute('requests')}
                />
              ) : (
                <StateNotice
                  kind="empty"
                  title="No Traffic Yet"
                  description="Send requests through CLIProxyAPI with the Usage Observer plugin enabled to populate live traffic charts."
                />
              )}
            </div>

            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Quota &amp; Rate-Limit Pressure</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('subscriptions')}>
                  All Seats ({rankedQuotas.totalCount})
                </Button>
              </div>
              <Flex direction="column" gap="spacing-2">
                {rankedQuotas.hasAnyQuotaData ? (
                  rankedQuotas.items.map((q) => {
                    const pct = q.pct ?? 0;
                    const fillClass = pct >= 85 ? 'cpa-bar-fill-danger' : pct >= 65 ? 'cpa-bar-fill-warn' : 'cpa-bar-fill-ok';
                    return (
                      <button
                        key={q.id}
                        type="button"
                        className="cpa-quota-row-btn"
                        onClick={() => openSubscription(q.id)}
                      >
                        <Flex justifyContent="space-between" alignItems="center" gap="spacing-1">
                          <Text variant="body-1" ellipsis>{q.name}</Text>
                          <Flex alignItems="center" gap="spacing-1">
                            <ProvenanceLabel provenance={q.provenance} />
                            <Text variant="caption-2" className="cpa-mono">
                              {q.pct === null ? 'Unknown' : `${Math.round(pct)}%`}
                            </Text>
                          </Flex>
                        </Flex>
                        <div className="cpa-bar-track">
                          <div className={fillClass} style={{ width: `${Math.min(100, pct)}%` }} />
                        </div>
                      </button>
                    );
                  })
                ) : (
                  <Text variant="body-1" color="secondary">
                    Live provider quota snapshots populate automatically as upstream rate-limit headers or provider quota adapters report windows. Unknown quotas are never fabricated from token counts.
                  </Text>
                )}
              </Flex>
            </div>
          </div>

          <div className="cpa-grid-2">
            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Provider Performance</Text>
                {hasManagement && (
                  <Button view="flat" size="xs" onClick={() => setRoute('providers')}>Manage Providers</Button>
                )}
              </div>
              <ConsoleTable
                data={providerRows}
                minWidth={520}
                emptyMessage="No provider activity recorded in selected window."
                columns={[
                  { id: 'provider', name: 'Provider', accessorKey: 'provider' },
                  { id: 'requests', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
                  {
                    id: 'failed',
                    name: 'Errors',
                    cell: (r) => (
                      <Label theme={r.failed > 0 ? 'warning' : 'success'} size="xs">
                        {r.failed}
                      </Label>
                    ),
                  },
                  { id: 'tokens', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.tokens)}</span> },
                  { id: 'p95', name: 'P95 Latency', cell: (r) => <span className="cpa-mono">{Math.round(r.p95)}ms</span> },
                  { id: 'cost', name: 'API-Equiv Value', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.apiEquivMicros)}</span> },
                ]}
              />
            </div>

            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Recent Activity</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('requests')}>Request Explorer</Button>
              </div>
              <ConsoleTable
                data={recentActivityRows}
                minWidth={420}
                onRowClick={() => setRoute('requests')}
                emptyMessage="No recent requests in the active window."
                columns={[
                  {
                    id: 'ts',
                    name: 'Time',
                    cell: (r) => <span className="cpa-mono">{new Date(r.ts).toLocaleTimeString()}</span>,
                  },
                  { id: 'model', name: 'Model', cell: (r) => <span className="cpa-mono">{r.model}</span> },
                  { id: 'harness', name: 'Harness', accessorKey: 'harness' },
                  {
                    id: 'status',
                    name: 'Status',
                    cell: (r) => <Label size="xs" theme={r.failed ? 'danger' : 'success'}>{r.status}</Label>,
                  },
                  { id: 'lat', name: 'Latency', cell: (r) => <span className="cpa-mono">{Math.round(r.latencyMs)}ms</span> },
                ]}
              />
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="cpa-hero-ledger">
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">PERIOD EXPENDITURE</Text>
              {metrics.mixedCurrencies ? (
                <Flex direction="column" gap="spacing-half">
                  <Text variant="header-2" className="cpa-num">Mixed Currencies</Text>
                  <Flex gap="spacing-1" wrap="wrap">
                    {Object.entries(metrics.currencyTotals).map(([cur, vals]) => (
                      <Label key={cur} theme="info" size="xs">
                        {formatMicrosCurrency(vals.actual_spend_micros ?? 0, cur)}
                      </Label>
                    ))}
                  </Flex>
                </Flex>
              ) : (
                <>
                  <Text variant="display-1" className="cpa-num">
                    {formatMicrosCurrency(metrics.actualSpendMicros, metrics.currency)}
                  </Text>
                  <Text variant="caption-2" color="secondary">
                    {dataMode === 'live'
                      ? `Confirmed: ${formatMicrosCurrency(metrics.confirmedSpendMicros, metrics.currency)} · Recurring: ${formatMicrosCurrency(metrics.configuredRecurringMicros, metrics.currency)} · Est. PAYG: ${formatMicrosCurrency(metrics.meteredPaygMicros, metrics.currency)}`
                      : 'Calendar billing ledger + metered PAYG'}
                  </Text>
                </>
              )}
            </div>
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
              <Text variant="display-1" className="cpa-num">
                {metrics.mixedCurrencies
                  ? 'Per-Currency'
                  : formatMicrosCurrency(metrics.apiEquivMicros, metrics.currency)}
              </Text>
              <Text variant="caption-2" color="secondary">
                Direct vendor list pricing ({formatPercent(metrics.pricingCoveragePct)} coverage)
              </Text>
            </div>
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">ESTIMATED SAVINGS &amp; BREAK-EVEN</Text>
              {metrics.mixedCurrencies ? (
                <>
                  <Text variant="header-2" className="cpa-num">Disabled (Mixed FX)</Text>
                  <Text variant="caption-2" color="secondary">Filter to one currency or inspect matrix per currency</Text>
                </>
              ) : (
                <>
                  <Text
                    variant="display-1"
                    className="cpa-num"
                    color={(metrics.netSavingsMicros ?? 0) >= 0 ? 'positive' : 'danger'}
                  >
                    {(metrics.netSavingsMicros ?? 0) >= 0 ? '+' : ''}
                    {formatMicrosCurrency(metrics.netSavingsMicros, metrics.currency)}
                  </Text>
                  <Text variant="caption-2" color="secondary">
                    {(metrics.actualSpendMicros ?? 0) > 0 && metrics.apiEquivMicros != null
                      ? `${(metrics.apiEquivMicros / (metrics.actualSpendMicros ?? 1)).toFixed(2)}x fleet break-even multiplier`
                      : 'Metered baseline'}
                  </Text>
                </>
              )}
            </div>
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">FINANCIAL RECONCILIATION</Text>
              <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                <Text variant="display-1" className="cpa-num">
                  {metrics.mixedCurrencies
                    ? '0 (All FX)'
                    : formatMicrosCurrency(metrics.residualMicros, metrics.currency)}
                </Text>
                <Label theme={metrics.reconciled ? 'success' : 'danger'} size="xs">
                  {metrics.reconciled ? 'EXACT' : 'DRIFT'}
                </Label>
                <Label theme={metrics.allocationStatus === 'finalised' ? 'success' : 'info'} size="xs">
                  {metrics.allocationStatus.toUpperCase()}
                </Label>
              </Flex>
              <Text variant="caption-2" color="secondary">Per-period Hamilton Largest Remainder · 0-micro residual</Text>
            </div>
          </div>

          {/* Central UX-02 Feature: Interactive Subscription × Harness Matrix */}
          <SubscriptionHarnessMatrix />

          <div className="cpa-grid-2">
            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Cumulative API-Equivalent vs Calendar-Accrued Spend</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('financial')}>Financial Analytics</Button>
              </div>
              {metrics.mixedCurrencies ? (
                <StateNotice
                  kind="partial"
                  title="Consolidated Chart Disabled for Mixed Currencies"
                  description="Filter to a single provider or subscription currency to plot cumulative expenditure without mixing incompatible FX units."
                />
              ) : cumulativeSeries.length > 0 ? (
                <ConsoleChart
                  data={breakEvenChartData}
                  height={240}
                  ariaLabel="Cumulative API-equivalent value versus calendar-accrued subscription expenditure"
                />
              ) : (
                <StateNotice
                  kind="empty"
                  title="No Priced Spend Yet"
                  description="Ingest events and configure subscriptions to plot the break-even curve."
                />
              )}
            </div>

            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Harness Cost Allocation</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('harnesses')}>All Harnesses</Button>
              </div>
              <ConsoleTable
                data={harnessSummaryRows}
                minWidth={420}
                onRowClick={(row) => openHarness(row.id)}
                emptyMessage="No harness consumption recorded in this window."
                columns={[
                  { id: 'name', name: 'Harness', accessorKey: 'name' },
                  { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.tokens)}</span> },
                  {
                    id: 'alloc',
                    name: 'Allocated',
                    cell: (r) => renderCurrencyCell(r.mixed, r.allocatedMicros, r.currency, r.currencyTotals, 'allocated_micros'),
                  },
                  {
                    id: 'share',
                    name: 'Share',
                    cell: (r) => <span className="cpa-mono">{r.sharePct == null ? 'Per-FX' : formatPercent(r.sharePct)}</span>,
                  },
                ]}
              />
            </div>
          </div>

          <div className="cpa-panel">
            <div className="cpa-panel-header">
              <Text variant="subheader-2">Subscription Performance &amp; Break-Even Scorecard</Text>
              <Button view="flat" size="xs" onClick={() => setRoute('subscriptions')}>Open Full Portfolio</Button>
            </div>
            <ConsoleTable
              data={subScorecardRows}
              onRowClick={(row) => openSubscription(row.id)}
              emptyMessage="No subscriptions configured yet."
              columns={[
                { id: 'name', name: 'Subscription', accessorKey: 'name' },
                { id: 'plan', name: 'Plan', accessorKey: 'plan' },
                { id: 'actual', name: 'Period Spend', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.actualMicros, r.currency)}</span> },
                { id: 'equiv', name: 'API-Equivalent', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.apiEquivMicros, r.currency)}</span> },
                {
                  id: 'savings',
                  name: 'Net Savings',
                  cell: (r) => (
                    <Text variant="body-1" className="cpa-mono" color={r.netSavingsMicros >= 0 ? 'positive' : 'danger'}>
                      {r.netSavingsMicros >= 0 ? '+' : ''}
                      {formatMicrosCurrency(r.netSavingsMicros, r.currency)}
                    </Text>
                  ),
                },
                {
                  id: 'roi',
                  name: 'Break-Even',
                  cell: (r) => (
                    <Label
                      theme={r.underutilized ? 'warning' : r.breakEvenRatio >= 1.5 ? 'success' : 'info'}
                      size="xs"
                      icon={r.underutilized ? <Icon data={TriangleExclamation} size={12} /> : undefined}
                    >
                      {r.breakEvenRatio.toFixed(2)}x
                    </Label>
                  ),
                },
              ]}
            />
          </div>
        </>
      )}
    </Flex>
  );
};
