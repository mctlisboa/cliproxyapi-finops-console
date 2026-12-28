import React, { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Text,
} from '@gravity-ui/uikit';
import {
  ArrowsRotateLeft,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleDollar,
  Pulse,
  TriangleExclamation,
} from '@gravity-ui/icons';
import type { AllocationMethod } from '@cliproxy-finops/synthetic-data';
import { ConsoleChart, ConsoleTable, ProvenanceLabel, StateNotice } from '@cliproxy-finops/ui';
import { ProviderLogo } from '../components/ProviderLogo';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import { SubscriptionHarnessMatrix } from '../components/SubscriptionHarnessMatrix';
import { LiveProxyOverviewPanel } from '../components/LiveProxyOverviewPanel';
import { useConsole, type OverviewLens } from '../state/consoleStore';
import {
  formatCountdown,
  formatLocalResetTime,
  formatObservationAge,
  formatRemainingLabel,
  normalizeQuotaWindow,
  sortNormalizedWindows,
  type NormalizedQuotaWindow,
} from '../utils/quotaDisplay';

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

function formatRelativeAge(ageMs: number | undefined): string {
  if (ageMs == null || ageMs < 0) return 'just now';
  const secs = Math.floor(ageMs / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const OverviewScreen: React.FC = () => {
  const {
    dataMode,
    accessMode,
    overviewLens,
    setOverviewLens,
    allocationMethod,
    setAllocationMethod,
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

  const [attentionExpanded, setAttentionExpanded] = useState(false);
  const [reconDetailsOpen, setReconDetailsOpen] = useState(false);

  const hasManagement = accessMode === 'full' || accessMode === 'management_only' || accessMode === 'demo';

  const metrics = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      const ov = liveSummary.overview;
      const errRate = ov.total_requests > 0 ? (ov.failed_requests / ov.total_requests) * 100 : 0;
      const byCurRecon = liveSummary.reconciliation.by_currency ?? {};
      const reconEntries = Object.values(byCurRecon);
      const driftedCurrencies = reconEntries.filter(
        (e) => !e.fleet.reconciled || !e.scoped.reconciled
      );
      const collectionHistoryComplete =
        ov.collection_history_complete !== undefined
          ? ov.collection_history_complete
          : (ov.financial_reporting_status ?? liveHealth?.financial_reporting_status) === 'complete';
      const collectionHistoryStatus =
        ov.collection_history_status ?? (collectionHistoryComplete ? 'complete' : ov.financial_reporting_status ?? 'unknown');
      const finStatus = ov.financial_reporting_status ?? liveHealth?.financial_reporting_status ?? 'unknown';
      const unpricedReqs = ov.unpriced_requests ?? 0;
      const pricedReqs = ov.priced_requests ?? Math.max(0, ov.total_requests - unpricedReqs);
      const pricedTokens = ov.priced_tokens ?? ov.total_tokens;
      const pricingTokenCovPct =
        ov.pricing_token_coverage_pct !== undefined ? ov.pricing_token_coverage_pct : ov.pricing_coverage_pct;
      const fallbackReqs = ov.fallback_estimate_requests ?? 0;
      const staleQuoteReqs = ov.stale_quote_requests ?? 0;
      const legacyReqs = ov.legacy_baseline_requests ?? 0;

      const comparisonTrustworthy =
        !ov.mixed_currencies &&
        collectionHistoryComplete &&
        finStatus === 'complete' &&
        unpricedReqs === 0 &&
        staleQuoteReqs === 0;

      return {
        totalRequests: ov.total_requests,
        failedRequests: ov.failed_requests,
        rateLimited: ov.rate_limited_requests,
        errorRatePct: errRate,
        totalTokens: ov.total_tokens,
        pricedRequests: pricedReqs,
        unpricedRequests: unpricedReqs,
        pricedTokens,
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
        pricingTokenCoveragePct: pricingTokenCovPct,
        fallbackEstimateReqs: fallbackReqs,
        staleQuoteReqs,
        legacyBaselineReqs: legacyReqs,
        attributionCoveragePct: ov.attribution_coverage_pct,
        completenessPct:
          ov.collection_completeness_pct !== undefined
            ? ov.collection_completeness_pct
            : liveHealth?.collection_completeness_pct ?? null,
        collectionHistoryComplete,
        collectionHistoryStatus,
        historicalDroppedEvents: ov.historical_dropped_events ?? 0,
        latestCollectorStatus: ov.latest_collector_status ?? finStatus,
        financialReportingStatus: finStatus,
        allocationStatus: liveSummary.window?.allocation_status ?? 'provisional',
        consumerFiltered: Boolean(liveSummary.window?.consumer_filtered),
        currency: ov.currency ?? 'USD',
        mixedCurrencies: Boolean(ov.mixed_currencies),
        currencyTotals: liveSummary.currency_totals ?? {},
        currencySummaries: liveSummary.currency_summaries ?? {},
        reconciled: liveSummary.reconciliation.reconciled,
        residualMicros: liveSummary.reconciliation.residual_micros,
        scopedResidualMicros: liveSummary.reconciliation.scoped_residual_micros ?? liveSummary.reconciliation.residual_micros,
        reconByCurrency: reconEntries,
        driftedCurrencies,
        comparisonTrustworthy,
        underutilizedSubs: liveSummary.subscriptions
          .filter((s) => s.underutilized && !s.currency_mismatch && s.break_even_ratio != null)
          .map((s) => ({
            id: s.id,
            name: s.name,
            currency: s.currency ?? 'USD',
            apiEquivCurrency: s.api_equiv_currency ?? s.currency ?? 'USD',
            actualMicros: s.prorated_fee_micros,
            apiEquivMicros: s.api_equiv_micros,
            netSavingsMicros: s.net_savings_micros,
            breakEvenRatio: s.break_even_ratio,
          })),
      };
    }

    const ov = syntheticSnapshot.overview;
    const unpricedReqs = syntheticSnapshot.filteredEvents.filter((e) => e.pricingStatus !== 'priced' && e.pricingStatus !== 'failed_zero').length;
    const pricedReqs = Math.max(0, ov.totalRequests - unpricedReqs);
    const pricedTokens = syntheticSnapshot.filteredEvents
      .filter((e) => e.pricingStatus === 'priced' || e.pricingStatus === 'failed_zero')
      .reduce((acc, e) => acc + e.totalTokens, 0);
    const pricingTokenCovPct = ov.totalTokens > 0 ? Math.round((pricedTokens / ov.totalTokens) * 1000) / 10 : 100;

    return {
      totalRequests: ov.totalRequests,
      failedRequests: ov.failedRequests,
      rateLimited: ov.rateLimitRequests,
      errorRatePct: ov.errorRatePct,
      totalTokens: ov.totalTokens,
      pricedRequests: pricedReqs,
      unpricedRequests: unpricedReqs,
      pricedTokens,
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
      pricingTokenCoveragePct: pricingTokenCovPct,
      fallbackEstimateReqs: 0,
      staleQuoteReqs: 0,
      legacyBaselineReqs: 0,
      attributionCoveragePct: ov.attributionCoveragePct,
      completenessPct: 100 as number | null,
      collectionHistoryComplete: true,
      collectionHistoryStatus: 'complete' as const,
      historicalDroppedEvents: 0,
      latestCollectorStatus: 'complete' as const,
      financialReportingStatus: 'complete' as const,
      allocationStatus: 'finalised' as const,
      consumerFiltered: false,
      currency: 'USD',
      mixedCurrencies: false,
      currencyTotals: {} as Record<string, { actual_spend_micros?: number; api_equiv_micros?: number; net_savings_micros?: number }>,
      currencySummaries: {} as Record<string, { currency: string; actual_spend_micros: number; api_equiv_micros: number; net_savings_micros: number | null; comparable: boolean }>,
      reconciled: syntheticSnapshot.reconciliation.reconciled,
      residualMicros: syntheticSnapshot.reconciliation.residualMicros as number | null,
      scopedResidualMicros: syntheticSnapshot.reconciliation.residualMicros as number | null,
      reconByCurrency: [] as Array<{
        currency: string;
        fleet: { actual_spend_micros: number; allocated_micros: number; unallocated_micros: number; residual_micros: number; reconciled: boolean };
        scoped: { actual_spend_micros: number; allocated_micros: number; unallocated_micros: number; residual_micros: number; reconciled: boolean };
      }>,
      driftedCurrencies: [] as Array<{
        currency: string;
        fleet: { residual_micros: number; reconciled: boolean };
        scoped: { residual_micros: number; reconciled: boolean };
      }>,
      comparisonTrustworthy: unpricedReqs === 0,
      underutilizedSubs: syntheticSnapshot.subscriptions
        .filter((s) => s.underutilized && s.breakEvenRatio != null)
        .map((s) => ({
          id: s.subscription.id,
          name: s.subscription.name,
          currency: s.subscription.currency ?? 'USD',
          apiEquivCurrency: 'USD',
          actualMicros: s.actualExpenditureMicros,
          apiEquivMicros: s.apiEquivMicros,
          netSavingsMicros: s.savingsMicros as number | null,
          breakEvenRatio: s.breakEvenRatio as number | null,
        })),
    };
  }, [dataMode, liveSummary, liveHealth, syntheticSnapshot]);

  // Calendar-accurate daily series (exact UTC overlap, zero silent 400-day truncation!)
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

  // Cumulative chart built strictly from true calendar daily accrual (disabled when mixed currencies!)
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

  // UX-02.1 P1: Rank ALL seats before slicing top 5:
  //   1. Exclude expired & stale snapshots from active warnings
  //   2. Rank active rate-limited blocks FIRST, then fresh utilization DESC across ALL seats
  //   3. Surface source, remaining units, window kind, reset time, and observation age
  const rankedQuotas = useMemo(() => {
    type RankedQuotaItem = {
      id: string;
      name: string;
      providerId: string;
      windows: NormalizedQuotaWindow[];
      pct: number | null;
      provenance: 'provider_reported' | 'local_count' | 'estimated' | 'unknown';
      rateLimited: boolean;
      isExpired: boolean;
      isStale: boolean;
      windowKind: string;
      remainingUnits: number | null;
      limitUnits: number | null;
      unitLabel: string;
      resetsAtMs: number | null;
      ageMs?: number;
    };

    const nowMs = Date.now();
    if (dataMode === 'synthetic') {
      const all: RankedQuotaItem[] = syntheticSnapshot.subscriptions.map((s) => {
        const windows = sortNormalizedWindows(
          s.subscription.quotaWindows.map((qw) =>
            normalizeQuotaWindow(
              {
                upstream_account_id: `acct-${s.subscription.id}`,
                subscription_id: s.subscription.id,
                provider_id: s.subscription.providerId,
                observed_at_ms: nowMs - 45_000,
                window_kind: qw.windowKind,
                model_scope: qw.modelScope || '*',
                provenance: qw.provenance,
                utilization_pct: qw.utilizationPct,
                remaining_pct: qw.utilizationPct != null ? 100 - qw.utilizationPct : null,
                remaining_units: qw.remainingUnits ?? null,
                limit_units: qw.limitUnits ?? null,
                unit_label: qw.unitLabel || 'percent',
                resets_at_ms: qw.resetsAtMs ?? null,
                rate_limited: (qw.utilizationPct ?? 0) >= 100,
              },
              nowMs
            )
          )
        );
        const planWindows = windows.filter((w) => !w.isGenericRateLimit);
        const top = planWindows[0] ?? windows[0];
        return {
          id: s.subscription.id,
          name: s.subscription.name,
          providerId: s.subscription.providerId,
          windows: planWindows.length > 0 ? planWindows : windows,
          pct: top?.utilizationPct ?? s.highestQuotaPct,
          provenance: (top?.snapshot.provenance ?? s.highestQuotaProvenance) as RankedQuotaItem['provenance'],
          rateLimited: windows.some((w) => w.isRejected),
          isExpired: windows.length > 0 && windows.every((w) => w.isExpired),
          isStale: windows.length > 0 && windows.every((w) => w.isStale),
          windowKind: top?.snapshot.window_kind ?? 'rolling_window',
          remainingUnits: top?.snapshot.remaining_units ?? null,
          limitUnits: top?.snapshot.limit_units ?? null,
          unitLabel: top?.snapshot.unit_label ?? 'percent',
          resetsAtMs: top?.snapshot.resets_at_ms ?? null,
          ageMs: 45_000,
        };
      });
      all.sort((a, b) => {
        if (a.rateLimited !== b.rateLimited) return a.rateLimited ? -1 : 1;
        return (b.pct ?? -1) - (a.pct ?? -1);
      });
      return {
        items: all.slice(0, 5),
        totalCount: all.length,
        constrained: all.filter((q) => !q.isExpired && !q.isStale && (q.rateLimited || (q.pct ?? 0) >= 85)),
        hasAnyQuotaData: all.some((q) => q.windows.length > 0 || q.pct !== null),
      };
    }

    const subs = liveSummary?.subscriptions ?? [];
    const all: RankedQuotaItem[] = subs.map((s) => {
      const normalized = sortNormalizedWindows(
        (s.quota_snapshots ?? []).map((q) => normalizeQuotaWindow(q, nowMs))
      );
      const planWindows = normalized.filter((w) => !w.isGenericRateLimit);
      const activeList = planWindows.length > 0 ? planWindows : normalized;
      // Pick most constrained fresh window for ranking ONLY; render ALL windows per seat!
      const ranked = [...activeList].sort((a, b) => {
        const aFresh = !a.isExpired && !a.isStale;
        const bFresh = !b.isExpired && !b.isStale;
        if (aFresh !== bFresh) return aFresh ? -1 : 1;
        if (a.isRejected !== b.isRejected) return a.isRejected ? -1 : 1;
        return (b.utilizationPct ?? -1) - (a.utilizationPct ?? -1);
      });
      const top = ranked[0];
      return {
        id: s.id,
        name: s.name,
        providerId: s.provider_id,
        windows: activeList,
        pct: top?.utilizationPct ?? null,
        provenance: (top?.snapshot.provenance ?? 'unknown') as RankedQuotaItem['provenance'],
        rateLimited: activeList.some((w) => w.isRejected),
        isExpired: activeList.length > 0 && activeList.every((w) => w.isExpired),
        isStale: activeList.length > 0 && activeList.every((w) => w.isStale),
        windowKind: top?.snapshot.window_kind ?? '',
        remainingUnits: top?.snapshot.remaining_units ?? null,
        limitUnits: top?.snapshot.limit_units ?? null,
        unitLabel: top?.snapshot.unit_label ?? '',
        resetsAtMs: top?.snapshot.resets_at_ms ?? null,
        ageMs: top?.ageMs,
      };
    });

    // Rank across ALL seats: fresh active blocks first -> fresh utilization DESC -> stale/expired last
    all.sort((a, b) => {
      const aActive = !a.isExpired && !a.isStale && a.pct !== null;
      const bActive = !b.isExpired && !b.isStale && b.pct !== null;
      if (aActive !== bActive) return aActive ? -1 : 1;
      if (a.rateLimited !== b.rateLimited) return a.rateLimited ? -1 : 1;
      return (b.pct ?? -1) - (a.pct ?? -1);
    });

    return {
      items: all.slice(0, 5),
      totalCount: all.length,
      constrained: all.filter((q) => !q.isExpired && !q.isStale && (q.rateLimited || (q.pct ?? 0) >= 85)),
      hasAnyQuotaData: all.some((q) => q.windows.length > 0 || q.pct !== null),
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const providerRows = useMemo(() => {
    if (dataMode === 'live' && liveSummary?.providers && liveSummary.providers.length > 0) {
      return liveSummary.providers.map((p) => ({
        provider: p.provider_id,
        requests: p.requests,
        failed: p.failed,
        tokens: p.total_tokens,
        apiEquivMicros: p.api_equiv_micros,
        p95: p.p95_latency_ms,
      }));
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
          apiEquivCurrency: s.api_equiv_currency ?? s.currency ?? 'USD',
          currencyMismatch: Boolean(s.currency_mismatch),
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
          apiEquivCurrency: 'USD',
          currencyMismatch: (s.subscription.currency ?? 'USD') !== 'USD' && s.apiEquivMicros > 0,
          actualMicros: s.actualExpenditureMicros,
          apiEquivMicros: s.apiEquivMicros,
          netSavingsMicros: s.savingsMicros as number | null,
          breakEvenRatio: s.actualExpenditureMicros > 0 ? (s.breakEvenRatio ?? 0) : null,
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

    if (!metrics.reconciled) {
      items.push({
        id: 'reconciliation-drift',
        theme: 'danger',
        title: 'Financial Reconciliation Drift Detected',
        message:
          metrics.driftedCurrencies.length > 0
            ? metrics.driftedCurrencies
                .map(
                  (d) =>
                    `${d.currency}: fleet residual ${formatMicrosCurrency(d.fleet.residual_micros, d.currency)}, scoped residual ${formatMicrosCurrency(d.scoped.residual_micros, d.currency)}`
                )
                .join(' · ')
            : `Non-zero micro-unit residual: ${formatMicrosCurrency(metrics.residualMicros, metrics.currency)}.`,
      });
    }

    if (metrics.financialReportingStatus === 'incomplete' || metrics.collectionHistoryStatus === 'incomplete') {
      items.push({
        id: 'telemetry-incomplete',
        theme: 'danger',
        title: `Collection History Incomplete${metrics.historicalDroppedEvents > 0 ? ` (${metrics.historicalDroppedEvents} dropped in window)` : ''}`,
        message:
          metrics.latestCollectorStatus === 'complete'
            ? 'The latest collector heartbeat is healthy, but earlier heartbeats in this period recorded dropped or queue-collected events. Definitive savings recommendations are suppressed.'
            : 'One or more telemetry collectors dropped or rejected events. Reported spend allocations reflect only captured traffic.',
        actionLabel: hasManagement ? 'Inspect Collector Health' : undefined,
        onAction: hasManagement ? () => setRoute('plugins') : undefined,
      });
    } else if (
      metrics.collectionHistoryStatus === 'unknown' ||
      metrics.financialReportingStatus === 'unknown' ||
      metrics.financialReportingStatus === 'stale' ||
      metrics.financialReportingStatus === 'migrating'
    ) {
      const effectiveStatus =
        metrics.collectionHistoryStatus === 'unknown' ? 'unknown' : metrics.financialReportingStatus;
      items.push({
        id: `telemetry-${effectiveStatus}`,
        theme: 'warning',
        title:
          effectiveStatus === 'unknown'
            ? 'Collection History Unknown for This Period'
            : `Collection Telemetry Status: ${effectiveStatus.toUpperCase()}`,
        message:
          effectiveStatus === 'migrating'
            ? 'Historical hourly rollup backfill is in progress. Totals will reconcile once migration completes.'
            : effectiveStatus === 'stale'
            ? 'No collector heartbeat received in the last 2 minutes. Verify the Usage Observer plugin or queue collector is running.'
            : 'No collector heartbeats were recorded during this reporting window. Historical completeness cannot be verified for this period.',
        actionLabel: hasManagement ? 'Inspect Collector Health' : undefined,
        onAction: hasManagement ? () => setRoute('plugins') : undefined,
      });
    }

    if (metrics.mixedCurrencies) {
      items.push({
        id: 'mixed-currencies',
        theme: 'warning',
        title: 'Multiple Currencies Active — Consolidated Savings Disabled',
        message: `Amounts remain strictly isolated by currency without implicit FX conversion: ${Object.entries(metrics.currencyTotals)
          .map(([cur, vals]) => {
            const act = vals.actual_spend_micros ?? 0;
            const eq = vals.api_equiv_micros ?? 0;
            return `${cur} spend ${formatMicrosCurrency(act, cur)} / API ${formatMicrosCurrency(eq, cur)}`;
          })
          .join(' · ')}.`,
      });
    }

    if (metrics.unpricedRequests > 0 || metrics.pricingCoveragePct < 100) {
      items.push({
        id: 'pricing-coverage',
        theme: 'warning',
        title: `Pricing coverage: ${formatPercent(metrics.pricingCoveragePct)} requests (${metrics.pricedRequests}/${metrics.totalRequests}) · ${formatPercent(metrics.pricingTokenCoveragePct)} tokens`,
        message: 'Unpriced or partially unsupported models are excluded from API-equivalent totals (never coerced to $0). Sync the Pricing Catalogue or add an override.',
        actionLabel: 'Open Pricing Catalogue',
        onAction: () => setRoute('pricing'),
      });
    }

    if (metrics.fallbackEstimateReqs > 0 || metrics.staleQuoteReqs > 0 || metrics.legacyBaselineReqs > 0) {
      items.push({
        id: 'pricing-provenance',
        theme: 'info',
        title: 'API-Equivalent Includes Fallback, Stale, or Legacy Estimates',
        message: `${metrics.fallbackEstimateReqs} OpenRouter estimate · ${metrics.staleQuoteReqs} stale quote · ${metrics.legacyBaselineReqs} legacy baseline request(s). Run a Pricing Catalogue sync to refresh primary quotes.`,
        actionLabel: 'Sync Prices',
        onAction: () => setRoute('pricing'),
      });
    }

    for (const q of rankedQuotas.constrained.slice(0, 2)) {
      items.push({
        id: `quota-${q.id}`,
        theme: 'danger',
        title: `Active quota pressure on ${q.name}: ${q.rateLimited ? 'Rate limited' : `${Math.round(q.pct ?? 0)}% used`}`,
        message: `${q.windowKind || 'Quota window'} (${q.provenance.replace(/_/g, ' ')} · ${formatRelativeAge(q.ageMs)}).`,
        actionLabel: 'Inspect Seat',
        onAction: () => openSubscription(q.id),
      });
    }

    if (metrics.comparisonTrustworthy) {
      for (const s of metrics.underutilizedSubs.slice(0, 2)) {
        if (s.breakEvenRatio == null) continue;
        items.push({
          id: `underutil-${s.id}`,
          theme: 'info',
          title: `Underused subscription: ${s.name} (${(s.breakEvenRatio * 100).toFixed(0)}% break-even)`,
          message: `${formatMicrosCurrency(s.apiEquivMicros, s.apiEquivCurrency)} API-equivalent value against ${formatMicrosCurrency(s.actualMicros, s.currency)} period expenditure.`,
          actionLabel: 'Inspect Seat',
          onAction: () => openSubscription(s.id),
        });
      }
    }

    return items;
  }, [metrics, rankedQuotas.constrained, hasManagement, setRoute, openSubscription]);

  // 02.1: Management-only Overview dashboard — never hides proxy state or fabricates $0 historical costs!
  if (dataMode === 'live' && accessMode === 'management_only') {
    return <LiveProxyOverviewPanel standalone />;
  }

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

  const highestSeverity = attentionItems.some((i) => i.theme === 'danger')
    ? 'danger'
    : attentionItems.some((i) => i.theme === 'warning')
    ? 'warning'
    : 'info';

  // Build real, non-hardcoded reconciliation display string
  const reconciliationDisplay = (() => {
    if (metrics.mixedCurrencies) {
      if (metrics.driftedCurrencies.length > 0) {
        return metrics.driftedCurrencies
          .map((d) => `${d.currency} ${formatMicrosCurrency(d.fleet.residual_micros, d.currency)}`)
          .join(' · ');
      }
      return `${metrics.reconByCurrency.length || Object.keys(metrics.currencyTotals).length} Currencies`;
    }
    return formatMicrosCurrency(metrics.residualMicros, metrics.currency);
  })();

  const reconciliationSubtitle = (() => {
    if (!metrics.reconciled) {
      if (metrics.driftedCurrencies.length > 0) {
        return `Drift in ${metrics.driftedCurrencies.map((d) => `${d.currency} (${d.fleet.residual_micros}μ fleet / ${d.scoped.residual_micros}μ scoped)`).join(', ')}`;
      }
      return `Non-zero residual: ${metrics.residualMicros ?? 'unknown'} micro-units`;
    }
    return 'All amounts reconciled';
  })();

  const reconciliationTechnicalDetail = (() => {
    if (metrics.mixedCurrencies && metrics.reconByCurrency.length > 0) {
      return `Hamilton per period · ${metrics.reconByCurrency.map((e) => `${e.currency}: fleet ${e.fleet.residual_micros}μ / scoped ${e.scoped.residual_micros}μ`).join(' · ')}`;
    }
    const fleetRes = metrics.residualMicros ?? 0;
    const scopedRes = metrics.scopedResidualMicros ?? 0;
    return `Hamilton per period · Fleet ${fleetRes}μ · Scoped ${scopedRes}μ`;
  })();

  const renderNeedsAttention = () => {
    if (attentionItems.length === 0) return null;
    return (
      <section aria-label="Needs attention" className="cpa-attention-compact">
        <button
          type="button"
          className="cpa-attention-summary-btn"
          aria-expanded={attentionExpanded}
          onClick={() => setAttentionExpanded((prev) => !prev)}
        >
          <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
            <Label size="xs" theme={highestSeverity}>
              {attentionItems.length} alert{attentionItems.length === 1 ? '' : 's'}
            </Label>
            <Text variant="body-2" ellipsis>
              Needs attention: {attentionItems[0]?.title}
              {attentionItems.length > 1 ? ` (+${attentionItems.length - 1} more)` : ''}
            </Text>
          </Flex>
          <Flex alignItems="center" gap="spacing-1" style={{ flexShrink: 0 }}>
            <Text variant="caption-2" color="secondary">
              {attentionExpanded ? 'Hide' : 'Details'}
            </Text>
            <Icon data={attentionExpanded ? ChevronUp : ChevronDown} size={14} />
          </Flex>
        </button>
        {attentionExpanded && (
          <Flex direction="column" gap="spacing-2" className="cpa-attention-expanded-body">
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
        )}
      </section>
    );
  };

  return (
    <Flex direction="column" gap="spacing-3">
      {/* Compact Overview Header + Operations / Costs Switch + Freshness */}
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <Text variant="header-2">Overview</Text>
          <Text variant="caption-2" color="secondary">
            {dataMode === 'live'
              ? `${formatCompactNumber(liveHealth?.total_events ?? metrics.totalRequests)} stored events`
              : 'Synthetic preview'}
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

        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {overviewLens === 'finops' && (
            <Select
              size="s"
              label="Allocation method"
              value={[allocationMethod]}
              onUpdate={(v) =>
                setAllocationMethod((v[0] ?? 'subscription_default') as AllocationMethod | 'subscription_default')
              }
              options={[
                { value: 'subscription_default', content: 'Subscription default' },
                { value: 'api_equivalent', content: 'Estimated API cost' },
                { value: 'tokens', content: 'Tokens' },
                { value: 'requests', content: 'Requests' },
              ]}
            />
          )}
          {dataMode === 'live' && (
            <Button
              view="outlined"
              size="s"
              loading={liveLoading}
              onClick={() => void refreshLive()}
              aria-label="Refresh telemetry"
            >
              <Icon data={ArrowsRotateLeft} size={14} />
              Refresh
            </Button>
          )}
          <SegmentedRadioGroup
            size="s"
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

      {overviewLens === 'operations' ? (
        <>
          {/* 1. Key Operational Figures */}
          <div className="cpa-metric-strip" data-testid="operations-kpi-strip">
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
              <Flex alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0 }}>
                <Label
                  theme={
                    metrics.financialReportingStatus === 'incomplete' || !metrics.collectionHistoryComplete
                      ? 'danger'
                      : metrics.financialReportingStatus === 'complete'
                      ? 'success'
                      : 'warning'
                  }
                  size="xs"
                  icon={<Icon data={metrics.financialReportingStatus === 'complete' && metrics.collectionHistoryComplete ? CircleCheck : TriangleExclamation} size={12} />}
                >
                  {metrics.financialReportingStatus.toUpperCase()}
                </Label>
                {metrics.completenessPct != null && (
                  <Text variant="body-2" className="cpa-mono">
                    {metrics.completenessPct.toFixed(2)}%
                  </Text>
                )}
              </Flex>
              <Text variant="caption-2" color="secondary" className="cpa-wrap-anywhere">
                {dataMode === 'live'
                  ? `Latest: ${metrics.latestCollectorStatus} · Window drops: ${metrics.historicalDroppedEvents}`
                  : 'Buffer 1.2% · 0 dropped'}
              </Text>
            </div>
          </div>

          {/* 2. Compact Expandable Needs Attention */}
          {renderNeedsAttention()}

          {/* 3. Primary Operational Analysis */}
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
                <Text variant="subheader-2">Remaining Quota by Seat &amp; Window</Text>
                <Flex alignItems="center" gap="spacing-1">
                  <Button view="flat" size="xs" onClick={() => setRoute('quota')}>
                    Quotas View
                  </Button>
                  <Button view="flat" size="xs" onClick={() => setRoute('subscriptions')}>
                    All Seats ({rankedQuotas.totalCount})
                  </Button>
                </Flex>
              </div>
              <Flex direction="column" gap="spacing-2">
                {rankedQuotas.hasAnyQuotaData ? (
                  rankedQuotas.items.map((q) => {
                    const nowMs = Date.now();
                    return (
                      <button
                        key={q.id}
                        type="button"
                        className="cpa-quota-row-btn"
                        onClick={() => openSubscription(q.id)}
                      >
                        <div className="cpa-quota-row-header">
                          <div className="cpa-quota-row-ident">
                            <ProviderLogo provider={q.providerId} size={18} />
                            <Text variant="body-1" ellipsis>{q.name}</Text>
                          </div>
                          <div className="cpa-quota-row-meta">
                            <Label size="xs" theme="normal">{q.providerId}</Label>
                            <ProvenanceLabel provenance={q.provenance} />
                          </div>
                        </div>
                        {q.windows.length === 0 ? (
                          <Text variant="caption-2" color="secondary">Unavailable</Text>
                        ) : (
                          <Flex direction="column" gap="spacing-1" style={{ minWidth: 0, width: '100%' }}>
                            {q.windows.map((w) => {
                              const rem = w.remainingPct;
                              const width = w.isExpired || rem === null ? 0 : Math.max(0, Math.min(100, rem));
                              const fillClass =
                                w.isExpired || w.isStale
                                  ? 'cpa-bar-fill-brand'
                                  : w.isRejected || (rem !== null && rem <= 15)
                                  ? 'cpa-bar-fill-danger'
                                  : rem !== null && rem <= 35
                                  ? 'cpa-bar-fill-warn'
                                  : 'cpa-bar-fill-ok';
                              return (
                                <Flex key={w.key} direction="column" gap="spacing-half" style={{ minWidth: 0, width: '100%' }}>
                                  <Flex justifyContent="space-between" alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0 }}>
                                    <Flex alignItems="center" gap="spacing-1" wrap="wrap" style={{ minWidth: 0, flex: '1 1 120px' }}>
                                      <Text variant="caption-2" color="secondary" className="cpa-wrap-anywhere">
                                        {w.windowLabel}
                                        {w.modelScopeLabel ? ` · ${w.modelScopeLabel}` : ''}
                                      </Text>
                                      {w.isExpired ? (
                                        <Label size="xs" theme="normal">Expired</Label>
                                      ) : w.isStale ? (
                                        <Label size="xs" theme="warning">Last known</Label>
                                      ) : w.isRejected ? (
                                        <Label size="xs" theme="danger">Exhausted</Label>
                                      ) : null}
                                    </Flex>
                                    <Text variant="caption-2" className="cpa-mono" style={{ flexShrink: 0 }}>
                                      {formatRemainingLabel(w)}
                                    </Text>
                                  </Flex>
                                  {!w.isExpired && rem !== null && (
                                    <div className="cpa-bar-track">
                                      <div className={fillClass} style={{ width: `${width}%` }} />
                                    </div>
                                  )}
                                  <Text variant="caption-2" color="secondary" className="cpa-wrap-anywhere">
                                    {w.snapshot.resets_at_ms != null
                                      ? `Resets ${formatCountdown(w.snapshot.resets_at_ms, nowMs)} (${formatLocalResetTime(w.snapshot.resets_at_ms, nowMs)})`
                                      : 'Reset unavailable'}
                                    {` · ${formatObservationAge(w.ageMs)}`}
                                  </Text>
                                </Flex>
                              );
                            })}
                          </Flex>
                        )}
                      </button>
                    );
                  })
                ) : (
                  <Text variant="body-1" color="secondary">
                    Unavailable — provider quota snapshots populate from upstream rate-limit headers or on-demand provider refreshes in Quotas. Missing allowances are never fabricated.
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
                  {
                    id: 'provider',
                    name: 'Provider',
                    cell: (r) => (
                      <Flex alignItems="center" gap="spacing-2">
                        <ProviderLogo provider={r.provider} size={18} />
                        <span>{r.provider}</span>
                      </Flex>
                    ),
                  },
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
          {dataMode === 'live' && hasManagement && <LiveProxyOverviewPanel />}
        </>
      ) : (
        <>
          {/* 1. Key Financial Figures (2x2 on phone so visible above the fold!) */}
          <div className="cpa-hero-ledger" data-testid="costs-kpi-ledger">
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">PERIOD COST</Text>
              {metrics.mixedCurrencies ? (
                <Flex direction="column" gap="spacing-half">
                  <Text variant="header-2" className="cpa-num">Per-Currency</Text>
                  <Flex gap="spacing-1" wrap="wrap">
                    {Object.entries(metrics.currencyTotals)
                      .filter(([, vals]) => (vals.actual_spend_micros ?? 0) > 0)
                      .map(([cur, vals]) => (
                        <Label key={cur} theme="info" size="xs">
                          {formatMicrosCurrency(vals.actual_spend_micros ?? 0, cur)}
                        </Label>
                      ))}
                  </Flex>
                </Flex>
              ) : (
                <>
                  <Text variant="header-1" className="cpa-num">
                    {formatMicrosCurrency(metrics.actualSpendMicros, metrics.currency)}
                  </Text>
                  <Text variant="caption-2" color="secondary">
                    {dataMode === 'live'
                      ? `Confirmed ${formatMicrosCurrency(metrics.confirmedSpendMicros, metrics.currency)} · Recurring ${formatMicrosCurrency(metrics.configuredRecurringMicros, metrics.currency)}`
                      : 'Calendar billing ledger + metered PAYG'}
                  </Text>
                </>
              )}
            </div>

            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">ESTIMATED API COST</Text>
              {metrics.mixedCurrencies ? (
                <Flex direction="column" gap="spacing-half">
                  <Text variant="header-2" className="cpa-num">Per-Currency</Text>
                  <Flex gap="spacing-1" wrap="wrap">
                    {Object.entries(metrics.currencyTotals)
                      .filter(([, vals]) => (vals.api_equiv_micros ?? 0) > 0)
                      .map(([cur, vals]) => (
                        <Label key={cur} theme="info" size="xs">
                          {formatMicrosCurrency(vals.api_equiv_micros ?? 0, cur)}
                        </Label>
                      ))}
                  </Flex>
                </Flex>
              ) : (
                <>
                  <Text variant="header-1" className="cpa-num">
                    {formatMicrosCurrency(metrics.apiEquivMicros, metrics.currency)}
                  </Text>
                  <Text variant="caption-2" color="secondary">
                    {formatPercent(metrics.pricingCoveragePct)} reqs ({metrics.pricedRequests}/{metrics.totalRequests}) · {formatPercent(metrics.pricingTokenCoveragePct)} tok
                    {metrics.fallbackEstimateReqs > 0 ? ' · incl. fallback est.' : ''}
                  </Text>
                </>
              )}
            </div>

            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">ESTIMATED DIFFERENCE</Text>
              {metrics.mixedCurrencies ? (
                <>
                  <Text variant="header-2" className="cpa-num">Separated (FX)</Text>
                  <Text variant="caption-2" color="secondary">Filter to one currency to compare</Text>
                </>
              ) : !metrics.comparisonTrustworthy ? (
                <>
                  <Text variant="header-2" className="cpa-num">Provisional</Text>
                  <Text variant="caption-2" color="secondary">
                    {metrics.unpricedRequests > 0
                      ? 'Unpriced requests excluded'
                      : metrics.collectionHistoryStatus === 'unknown'
                      ? 'Collection history unknown for period'
                      : !metrics.collectionHistoryComplete
                      ? 'Collection history incomplete'
                      : 'Stale or incomplete telemetry'}
                  </Text>
                </>
              ) : (() => {
                const net = metrics.netSavingsMicros ?? 0;
                const actual = metrics.actualSpendMicros ?? 0;
                const apiVal = metrics.apiEquivMicros ?? 0;
                const ratio = actual > 0 ? apiVal / actual : null;
                const ratioCopy =
                  ratio == null
                    ? 'Undefined at $0 cost'
                    : ratio > 0 && ratio < 0.01
                    ? 'Less than 1% of subscription cost'
                    : ratio === 0
                    ? '0% of subscription cost'
                    : `${ratio.toFixed(2)}x break-even`;
                if (net < 0) {
                  return (
                    <>
                      <Text variant="header-2" className="cpa-num" color="danger">
                        {formatMicrosCurrency(Math.abs(net), metrics.currency)} above API pricing
                      </Text>
                      <Text variant="caption-2" color="secondary">
                        Subscription cost {formatMicrosCurrency(actual, metrics.currency)} · Estimated API cost {formatMicrosCurrency(apiVal, metrics.currency)}
                        {ratio != null && ratio < 0.01 ? ' · Less than 1% of subscription cost' : ''}
                      </Text>
                    </>
                  );
                }
                return (
                  <>
                    <Text variant="header-1" className="cpa-num" color="positive">
                      +{formatMicrosCurrency(net, metrics.currency)}
                    </Text>
                    <Text variant="caption-2" color="secondary">
                      {ratioCopy}
                    </Text>
                  </>
                );
              })()}
            </div>

            <div className="cpa-hero-cell" data-testid="reconciliation-card">
              <Text variant="caption-2" color="secondary">FINANCIAL RECONCILIATION</Text>
              <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                <Text variant="header-1" className="cpa-num">
                  {reconciliationDisplay}
                </Text>
                <Label theme={metrics.reconciled ? 'success' : 'danger'} size="xs">
                  {metrics.reconciled ? 'EXACT' : 'DRIFT'}
                </Label>
                <Label theme={metrics.allocationStatus === 'finalised' ? 'success' : 'info'} size="xs">
                  {metrics.allocationStatus.toUpperCase()}
                </Label>
              </Flex>
              <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                <Text variant="caption-2" color={metrics.reconciled ? 'secondary' : 'danger'}>
                  {reconciliationSubtitle}
                </Text>
                <Button
                  view="flat-secondary"
                  size="xs"
                  onClick={() => setReconDetailsOpen((v) => !v)}
                  aria-expanded={reconDetailsOpen}
                >
                  {reconDetailsOpen ? 'Hide details' : 'Calculation details'}
                </Button>
              </Flex>
              {reconDetailsOpen && (
                <Text variant="caption-2" color="secondary" className="cpa-mono">
                  {reconciliationTechnicalDetail}
                </Text>
              )}
            </div>
          </div>

          {/* 2. Compact Expandable Needs Attention (keeps Matrix visible at 1280x720!) */}
          {renderNeedsAttention()}

          {/* 3. Primary Analysis: Interactive Subscription × Harness Matrix */}
          <SubscriptionHarnessMatrix />

          {/* 4. Supporting Trends & Breakdowns */}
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
                {
                  id: 'equiv',
                  name: 'API-Equivalent',
                  cell: (r) => (
                    <span className="cpa-mono">
                      {formatMicrosCurrency(r.apiEquivMicros, r.apiEquivCurrency === 'MIXED' ? 'USD' : r.apiEquivCurrency)}
                    </span>
                  ),
                },
                {
                  id: 'savings',
                  name: 'Net Savings',
                  cell: (r) =>
                    r.currencyMismatch || r.netSavingsMicros == null ? (
                      <Label theme="info" size="xs">FX mismatch</Label>
                    ) : (
                      <Text variant="body-1" className="cpa-mono" color={r.netSavingsMicros >= 0 ? 'positive' : 'danger'}>
                        {r.netSavingsMicros >= 0 ? '+' : ''}
                        {formatMicrosCurrency(r.netSavingsMicros, r.currency)}
                      </Text>
                    ),
                },
                {
                  id: 'roi',
                  name: 'Break-Even',
                  cell: (r) =>
                    r.currencyMismatch ? (
                      <Label theme="normal" size="xs">N/A (FX)</Label>
                    ) : r.breakEvenRatio == null ? (
                      <Label theme="normal" size="xs">Undefined ($0)</Label>
                    ) : (
                      <Label
                        theme={r.underutilized ? 'warning' : r.breakEvenRatio >= 1.5 ? 'success' : 'info'}
                        size="xs"
                        icon={r.underutilized ? <Icon data={TriangleExclamation} size={12} /> : undefined}
                      >
                        {r.breakEvenRatio > 0 && r.breakEvenRatio < 0.01 ? '<1%' : `${r.breakEvenRatio.toFixed(2)}x`}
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
