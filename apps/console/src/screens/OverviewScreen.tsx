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
  CircleCheck,
  CircleDollar,
  Pulse,
  Sparkles,
  TriangleExclamation,
} from '@gravity-ui/icons';
import { ConsoleChart, ConsoleTable, ProvenanceLabel, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import { useConsole, type OverviewLens } from '../state/consoleStore';

export const OverviewScreen: React.FC = () => {
  const {
    dataMode,
    overviewLens,
    setOverviewLens,
    syntheticSnapshot,
    liveSummary,
    liveHealth,
    liveLoading,
    liveError,
    refreshLive,
    setDataMode,
    openSubscription,
    setRoute,
  } = useConsole();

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
        underutilizedSubs: liveSummary.subscriptions.filter((s) => s.underutilized),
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
          prorated_fee_micros: s.actualExpenditureMicros,
          api_equiv_micros: s.apiEquivMicros,
          net_savings_micros: s.savingsMicros,
          break_even_ratio: s.breakEvenRatio ?? 0,
        })),
    };
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const dailyData = useMemo(() => {
    if (dataMode === 'live' && liveSummary) {
      return liveSummary.daily_series.map((d) => ({
        date: d.date,
        requests: d.requests,
        rateLimited: d.rate_limited,
        apiEquivUsd: d.api_equiv_micros / 1_000_000,
      }));
    }
    return syntheticSnapshot.dailySeries.map((d) => ({
      date: d.dayKey,
      requests: d.requests,
      rateLimited: d.rateLimitRequests,
      apiEquivUsd: d.apiEquivMicros / 1_000_000,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const cumulativeSeries = useMemo(() => {
    let cumApi = 0;
    const n = Math.max(1, dailyData.length);
    const dailySpendUsd = (metrics.actualSpendMicros ?? 0) / 1_000_000 / n;
    return dailyData.map((d, i) => {
      cumApi += d.apiEquivUsd;
      return {
        date: d.date,
        cumApi: Math.round(cumApi * 100) / 100,
        cumActual: Math.round(dailySpendUsd * (i + 1) * 100) / 100,
      };
    });
  }, [dailyData, metrics.actualSpendMicros]);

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
          name: 'Cumulative API-Equivalent ($)',
          data: cumulativeSeries.map((d) => ({ x: d.date, y: d.cumApi })),
        },
        {
          type: 'line' as const,
          name: 'Cumulative Actual Spend ($)',
          data: cumulativeSeries.map((d) => ({ x: d.date, y: d.cumActual })),
        },
      ],
    },
    xAxis: { type: 'category' as const, categories: cumulativeSeries.map((d) => d.date) },
    legend: { enabled: true },
  };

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

  return (
    <Flex direction="column" gap="spacing-3">
      {/* Overview Header + A+B Operations / FinOps Lens Switch */}
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">
            {overviewLens === 'operations'
              ? 'Operations Overview — Proxy Fleet & Reliability'
              : 'FinOps Overview — Subscription Economics & Savings'}
          </Text>
          <Text variant="body-1" color="secondary">
            {dataMode === 'live'
              ? `Live SQLite/Postgres telemetry (${liveHealth?.total_events ?? metrics.totalRequests} stored events) · Exact integer micro-USD math`
              : '92-day deterministic synthetic dataset · Zero upstream CLIProxyAPI fork required'}
          </Text>
        </Flex>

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
              <span>FinOps</span>
            </Flex>
          </SegmentedRadioGroup.Option>
        </SegmentedRadioGroup>
      </Flex>

      {metrics.financialReportingStatus === 'incomplete' && (
        <Alert
          theme="danger"
          title={`Financial Reporting Status: INCOMPLETE (${metrics.completenessPct == null ? 'unknown' : `${metrics.completenessPct.toFixed(2)}%`} persisted completeness)`}
          message="One or more telemetry collectors dropped or rejected events. Reported spend allocations reflect only captured traffic."
          actions={<Alert.Action onClick={() => setRoute('plugins')}>Inspect Collector Health</Alert.Action>}
        />
      )}

      {(metrics.financialReportingStatus === 'unknown' || metrics.financialReportingStatus === 'stale' || metrics.financialReportingStatus === 'migrating') && (
        <Alert
          theme="warning"
          title={`Collection Telemetry Status: ${metrics.financialReportingStatus.toUpperCase()}`}
          message={
            metrics.financialReportingStatus === 'migrating'
              ? 'Historical hourly rollup backfill is in progress. Totals will reconcile once migration completes.'
              : metrics.financialReportingStatus === 'stale'
              ? 'No collector heartbeat received in the last 2 minutes. Verify the Usage Observer plugin or queue collector is running.'
              : 'No telemetry collector heartbeat has been recorded yet. Completeness cannot be verified until a collector connects.'
          }
          actions={<Alert.Action onClick={() => setRoute('plugins')}>Inspect Collector Health</Alert.Action>}
        />
      )}

      {metrics.mixedCurrencies && (
        <Alert
          theme="warning"
          title="Multiple Billing Currencies Active — Consolidated USD Sum Disabled"
          message={`Active subscriptions span multiple currencies: ${Object.entries(metrics.currencyTotals)
            .map(([cur, vals]) => `${cur} ${((vals.actual_spend_micros ?? 0) / 1_000_000).toFixed(2)}`)
            .join(' · ')}. Amounts are separated by currency without implicit FX conversion.`}
        />
      )}

      {metrics.pricingCoveragePct < 100 && (
        <Alert
          theme="warning"
          title={`Pricing coverage is ${formatPercent(metrics.pricingCoveragePct)} — unpriced models are excluded (never coerced to $0)`}
          message="Visit Pricing Configuration to attach a custom schedule override and automatically re-price historical requests."
          actions={
            <Alert.Action onClick={() => setRoute('pricing')}>Configure Pricing</Alert.Action>
          }
        />
      )}

      {overviewLens === 'operations' ? (
        <>
          <div className="cpa-metric-strip">
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">TOTAL REQUESTS</Text>
              <Text variant="header-2" className="cpa-num">{formatCompactNumber(metrics.totalRequests)}</Text>
              <Text variant="caption-2" color="secondary">
                {formatCompactNumber(metrics.totalTokens)} total tokens
              </Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">ERROR / 429 RATE</Text>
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
              <Text variant="caption-2" color="secondary">ACTUAL VS API-EQUIV</Text>
              {metrics.mixedCurrencies ? (
                <>
                  <Text variant="subheader-2" className="cpa-num">Mixed Currencies</Text>
                  <Flex gap="spacing-1" wrap="wrap">
                    {Object.entries(metrics.currencyTotals).map(([cur, vals]) => (
                      <Label key={cur} theme="info" size="xs">
                        {formatMicrosCurrency(vals.actual_spend_micros ?? 0, cur)}
                      </Label>
                    ))}
                  </Flex>
                </>
              ) : (
                <>
                  <Text variant="header-2" className="cpa-num">
                    {formatMicrosCurrency(metrics.actualSpendMicros, metrics.currency)}
                  </Text>
                  <Text variant="caption-2" color="positive">
                    {formatMicrosCurrency(metrics.apiEquivMicros, metrics.currency)} API value
                  </Text>
                </>
              )}
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">ATTRIBUTION COVERAGE</Text>
              <Text variant="header-2" className="cpa-num">{formatPercent(metrics.attributionCoveragePct)}</Text>
              <Text variant="caption-2" color="secondary">HMAC client key mapped</Text>
            </div>
            <div className="cpa-metric-cell">
              <Text variant="caption-2" color="secondary">COLLECTION COMPLETENESS</Text>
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
                <Text variant="subheader-2">Traffic Volume &amp; HTTP 429 Rate-Limit Events</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('live')}>Open Live Stream</Button>
              </div>
              {dailyData.length > 0 ? (
                <ConsoleChart data={trafficChartData} height={240} />
              ) : (
                <StateNotice kind="empty" title="No Traffic Yet" description="Send requests through CLIProxyAPI with the Usage Observer plugin enabled to populate live traffic charts." />
              )}
            </div>

            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Quota Pressure &amp; Cooldown Rail</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('subscriptions')}>All Seats</Button>
              </div>
              <Flex direction="column" gap="spacing-2">
                {dataMode === 'synthetic' ? (
                  syntheticSnapshot.subscriptions.slice(0, 5).map((s) => {
                    const pct = s.highestQuotaPct ?? 0;
                    const fillClass = pct >= 85 ? 'cpa-bar-fill-danger' : pct >= 65 ? 'cpa-bar-fill-warn' : 'cpa-bar-fill-ok';
                    return (
                      <Flex
                        key={s.subscription.id}
                        direction="column"
                        gap="spacing-half"
                        style={{ cursor: 'pointer' }}
                        onClick={() => openSubscription(s.subscription.id)}
                      >
                        <Flex justifyContent="space-between" alignItems="center" gap="spacing-1">
                          <Text variant="body-1" ellipsis>{s.subscription.name}</Text>
                          <Flex alignItems="center" gap="spacing-1">
                            <ProvenanceLabel provenance={s.highestQuotaProvenance} />
                            <Text variant="caption-2" className="cpa-mono">
                              {s.highestQuotaPct === null ? 'Unknown' : `${Math.round(pct)}%`}
                            </Text>
                          </Flex>
                        </Flex>
                        <div className="cpa-bar-track">
                          <div className={fillClass} style={{ width: `${Math.min(100, pct)}%` }} />
                        </div>
                      </Flex>
                    );
                  })
                ) : (liveSummary?.subscriptions ?? []).some((s) => (s.quota_snapshots?.length ?? 0) > 0) ? (
                  (liveSummary?.subscriptions ?? []).slice(0, 5).map((s) => {
                    const top = [...(s.quota_snapshots ?? [])].sort(
                      (a, b) => (b.utilization_pct ?? -1) - (a.utilization_pct ?? -1)
                    )[0];
                    const pct = top?.utilization_pct ?? null;
                    const fillClass =
                      (pct ?? 0) >= 85 ? 'cpa-bar-fill-danger' : (pct ?? 0) >= 65 ? 'cpa-bar-fill-warn' : 'cpa-bar-fill-ok';
                    return (
                      <Flex
                        key={s.id}
                        direction="column"
                        gap="spacing-half"
                        style={{ cursor: 'pointer' }}
                        onClick={() => openSubscription(s.id)}
                      >
                        <Flex justifyContent="space-between" alignItems="center" gap="spacing-1">
                          <Text variant="body-1" ellipsis>{s.name}</Text>
                          <Flex alignItems="center" gap="spacing-1">
                            <ProvenanceLabel provenance={top?.provenance ?? 'unknown'} />
                            <Text variant="caption-2" className="cpa-mono">
                              {pct === null ? 'Unknown' : `${Math.round(pct)}%`}
                            </Text>
                          </Flex>
                        </Flex>
                        <div className="cpa-bar-track">
                          <div className={fillClass} style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
                        </div>
                      </Flex>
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

          <div className="cpa-panel">
            <div className="cpa-panel-header">
              <Text variant="subheader-2">Provider Fleet Health</Text>
              <Button view="flat" size="xs" onClick={() => setRoute('providers')}>Manage Providers</Button>
            </div>
            <ConsoleTable
              data={providerRows}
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
        </>
      ) : (
        <>
          <div className="cpa-hero-ledger">
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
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
              <Text variant="caption-2" color="secondary">ESTIMATED NET SAVINGS</Text>
              {metrics.mixedCurrencies ? (
                <>
                  <Text variant="header-2" className="cpa-num">Disabled (Mixed FX)</Text>
                  <Text variant="caption-2" color="secondary">Filter to one currency or configure FX</Text>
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
                      ? `${(metrics.apiEquivMicros / (metrics.actualSpendMicros ?? 1)).toFixed(2)}x fleet ROI multiplier`
                      : 'Metered baseline'}
                  </Text>
                </>
              )}
            </div>
            <div className="cpa-hero-cell">
              <Text variant="caption-2" color="secondary">ALLOCATION RECONCILIATION</Text>
              <Flex alignItems="center" gap="spacing-1">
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
              <Text variant="caption-2" color="secondary">Per-period Hamilton Largest Remainder · 0-micro tolerance</Text>
            </div>
          </div>

          <div className="cpa-grid-2">
            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Text variant="subheader-2">Cumulative Spend vs API-Equivalent Break-Even Curve</Text>
                <Button view="flat" size="xs" onClick={() => setRoute('financial')}>Allocation Sensitivity</Button>
              </div>
              {cumulativeSeries.length > 0 ? (
                <ConsoleChart data={breakEvenChartData} height={240} />
              ) : (
                <StateNotice kind="empty" title="No Priced Spend Yet" description="Ingest events and configure subscriptions to plot the break-even curve." />
              )}
            </div>

            <div className="cpa-panel">
              <div className="cpa-panel-header">
                <Flex alignItems="center" gap="spacing-1">
                  <Icon data={Sparkles} size={16} />
                  <Text variant="subheader-2">Live Optimization Opportunities</Text>
                </Flex>
                <Label theme="info" size="xs">
                  {metrics.underutilizedSubs.length + (metrics.pricingCoveragePct < 100 ? 1 : 0)} actions
                </Label>
              </div>
              <Flex direction="column" gap="spacing-2">
                {metrics.underutilizedSubs.map((s) => (
                  <Alert
                    key={s.id}
                    theme="warning"
                    title={`Underutilized seat: ${s.name}`}
                    message={`Break-even ${(s.break_even_ratio * 100).toFixed(0)}% (${formatMicrosUsd(s.api_equiv_micros)} API value vs ${formatMicrosUsd(s.prorated_fee_micros)} fee). Consolidating or rotating workloads recovers up to ${formatMicrosUsd(Math.abs(s.net_savings_micros))}.`}
                    actions={<Alert.Action onClick={() => openSubscription(s.id)}>Inspect Seat</Alert.Action>}
                  />
                ))}
                {metrics.financialReportingStatus === 'incomplete' && (
        <Alert
          theme="danger"
          title={`Financial Reporting Status: INCOMPLETE (${metrics.completenessPct == null ? 'unknown' : `${metrics.completenessPct.toFixed(2)}%`} persisted completeness)`}
          message="One or more telemetry collectors dropped or rejected events. Reported spend allocations reflect only captured traffic."
          actions={<Alert.Action onClick={() => setRoute('plugins')}>Inspect Collector Health</Alert.Action>}
        />
      )}

      {(metrics.financialReportingStatus === 'unknown' || metrics.financialReportingStatus === 'stale' || metrics.financialReportingStatus === 'migrating') && (
        <Alert
          theme="warning"
          title={`Collection Telemetry Status: ${metrics.financialReportingStatus.toUpperCase()}`}
          message={
            metrics.financialReportingStatus === 'migrating'
              ? 'Historical hourly rollup backfill is in progress. Totals will reconcile once migration completes.'
              : metrics.financialReportingStatus === 'stale'
              ? 'No collector heartbeat received in the last 2 minutes. Verify the Usage Observer plugin or queue collector is running.'
              : 'No telemetry collector heartbeat has been recorded yet. Completeness cannot be verified until a collector connects.'
          }
          actions={<Alert.Action onClick={() => setRoute('plugins')}>Inspect Collector Health</Alert.Action>}
        />
      )}

      {metrics.mixedCurrencies && (
        <Alert
          theme="warning"
          title="Multiple Billing Currencies Active — Consolidated USD Sum Disabled"
          message={`Active subscriptions span multiple currencies: ${Object.entries(metrics.currencyTotals)
            .map(([cur, vals]) => `${cur} ${((vals.actual_spend_micros ?? 0) / 1_000_000).toFixed(2)}`)
            .join(' · ')}. Amounts are separated by currency without implicit FX conversion.`}
        />
      )}

      {metrics.pricingCoveragePct < 100 && (
                  <Alert
                    theme="info"
                    title="Unpriced Model Exposure"
                    message={`${formatPercent(100 - metrics.pricingCoveragePct)} of requests lack an active pricing schedule and are excluded from savings totals.`}
                    actions={<Alert.Action onClick={() => setRoute('pricing')}>Add Schedule</Alert.Action>}
                  />
                )}
                {metrics.underutilizedSubs.length === 0 && metrics.pricingCoveragePct === 100 && (
                  <Flex alignItems="center" gap="spacing-2">
                    <Icon data={CircleCheck} size={18} />
                    <Text variant="body-1" color="positive">
                      All active subscriptions are operating above break-even with 100% pricing coverage.
                    </Text>
                  </Flex>
                )}
              </Flex>
            </div>
          </div>

          <div className="cpa-panel">
            <div className="cpa-panel-header">
              <Text variant="subheader-2">Subscription Break-Even Scorecard</Text>
              <Button view="flat" size="xs" onClick={() => setRoute('subscriptions')}>Open Full Portfolio</Button>
            </div>
            <ConsoleTable
              data={subScorecardRows}
              onRowClick={(row) => openSubscription(row.id)}
              emptyMessage="No subscriptions configured yet."
              columns={[
                { id: 'name', name: 'Subscription', accessorKey: 'name' },
                { id: 'plan', name: 'Plan', accessorKey: 'plan' },
                { id: 'actual', name: 'Actual Spend', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.actualMicros, r.currency)}</span> },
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
