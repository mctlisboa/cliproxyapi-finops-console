import React, { useMemo } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import { Button, Flex, Icon, Label, Progress, Text } from '@gravity-ui/uikit';
import { ChevronRight, Sparkles } from '@gravity-ui/icons';
import {
  formatDeltaPct,
  formatNumber,
  formatPct,
  formatTokensCompact,
  formatUsdMicros,
} from '@cliproxy-finops/synthetic-data';
import type { FinOpsStore } from '../state/useFinOpsStore';
import { FinChart } from '../components/FinPrimitives';

export const FinOverviewScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const {
    snapshot,
    openSubscriptionDetail,
    openHarnessDetail,
    setScreen,
    addKimiPreviewPricing,
    pricingSchedules,
    settings,
  } = store;
  const { overview, comparison, dailySeries, subscriptions, harnesses, projects, reconciliation } =
    snapshot;

  const hasKimiPrice = pricingSchedules.some((s) => s.modelId === 'kimi-k2.5-preview');
  const underutilSubs = subscriptions.filter((s) => s.underutilized);
  const underutilMonthlyWasteMicros = underutilSubs.reduce(
    (acc, s) => acc + s.subscription.monthlyFeeMicros,
    0
  );
  const roiMultiplier =
    overview.actualExpenditureMicros > 0
      ? overview.apiEquivMicros / overview.actualExpenditureMicros
      : 0;

  // Cumulative Break-Even Chart: Actual Expenditure vs API-Equivalent Value
  const cumulativeChart = useMemo<ChartData>(() => {
    let cumActual = 0;
    let cumEquiv = 0;
    const pts = dailySeries.map((d, i) => {
      cumActual += d.actualExpenditureMicros;
      cumEquiv += d.apiEquivMicros;
      return {
        idx: i,
        actual: Number((cumActual / 1_000_000).toFixed(2)),
        equiv: Number((cumEquiv / 1_000_000).toFixed(2)),
      };
    });
    return {
      series: {
        data: [
          {
            type: 'area',
            name: 'Cumulative API-Equivalent Value (USD)',
            data: pts.map((p) => ({ x: p.idx, y: p.equiv })),
          },
          {
            type: 'line',
            name: 'Cumulative Actual Expenditure (USD)',
            data: pts.map((p) => ({ x: p.idx, y: p.actual })),
          },
        ],
      },
      xAxis: { type: 'category', categories: dailySeries.map((d) => d.dayKey.slice(5)) },
      yAxis: [{ title: { text: 'Cumulative USD' } }],
      legend: { enabled: true },
    };
  }, [dailySeries]);

  const harnessSpendChart = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'bar-y',
            name: 'Allocated Actual (USD)',
            data: harnesses.map((h) => ({
              y: h.harness.displayName,
              x: Number((h.allocatedActualMicros / 1_000_000).toFixed(2)),
            })),
          },
          {
            type: 'bar-y',
            name: 'API-Equivalent (USD)',
            data: harnesses.map((h) => ({
              y: h.harness.displayName,
              x: Number((h.apiEquivMicros / 1_000_000).toFixed(2)),
            })),
          },
        ],
      },
      yAxis: [{ type: 'category', categories: harnesses.map((h) => h.harness.displayName) }],
      xAxis: { title: { text: 'USD' } },
      legend: { enabled: true },
    }),
    [harnesses]
  );

  const projectSharePie = useMemo<ChartData>(
    () => ({
      series: {
        data: [
          {
            type: 'pie',
            innerRadius: '52%',
            data: projects
              .filter((p) => p.allocatedActualMicros > 0)
              .map((p) => ({
                name: `${p.project.displayName} (${p.project.costCentre})`,
                value: Number((p.allocatedActualMicros / 1_000_000).toFixed(2)),
              })),
          },
        ],
      },
      legend: { enabled: true },
    }),
    [projects]
  );

  const forecastPctOfBudget =
    settings.monthlyBudgetCapUsd > 0
      ? (overview.monthlyForecastMicros / 1_000_000 / settings.monthlyBudgetCapUsd) * 100
      : 0;

  return (
    <Flex direction="column" gap="spacing-5">
      {/* Executive Financial Ledger Hero */}
      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Flex justifyContent="space-between" alignItems="center">
            <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE ({overview.windowDays}d)</Text>
            {comparison && (
              <Label size="xs" theme="normal">{formatDeltaPct(comparison.actualExpenditurePct)}</Label>
            )}
          </Flex>
          <Text variant="header-1" className="fin-num">
            {formatUsdMicros(overview.actualExpenditureMicros)}
          </Text>
          <Text variant="caption-2" color="secondary" className="fin-num">
            {formatUsdMicros(overview.confirmedExpenditureMicros)} confirmed ·{' '}
            {formatUsdMicros(overview.configuredExpenditureMicros)} est/PAYG
          </Text>
        </div>

        <div className="fin-ledger-tile">
          <Flex justifyContent="space-between" alignItems="center">
            <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
            <Label size="xs" theme={reconciliation.pricingCoveragePct >= 95 ? 'info' : 'warning'}>
              {formatPct(reconciliation.pricingCoveragePct)} priced
            </Label>
          </Flex>
          <Text variant="header-1" className="fin-num">
            {formatUsdMicros(overview.apiEquivMicros)}
          </Text>
          <Text variant="caption-2" color="secondary" className="fin-num">
            {formatTokensCompact(overview.totalTokens)} tokens · {formatNumber(overview.totalRequests)} reqs
          </Text>
        </div>

        <div className="fin-ledger-tile fin-ledger-tile-highlight">
          <Flex justifyContent="space-between" alignItems="center">
            <Text variant="caption-2" color="secondary">NET ESTIMATED SAVINGS</Text>
            <Label size="xs" theme={overview.estimatedSavingsMicros >= 0 ? 'success' : 'danger'}>
              {roiMultiplier.toFixed(2)}× ROI
            </Label>
          </Flex>
          <Text
            variant="header-1"
            color={overview.estimatedSavingsMicros >= 0 ? 'positive' : 'danger'}
            className="fin-num"
          >
            {formatUsdMicros(overview.estimatedSavingsMicros, { signed: true })}
          </Text>
          <Text variant="caption-2" color="secondary" className="fin-num">
            Eff. {formatUsdMicros(overview.effectiveCostPer1MTokensMicros)}/1M ·{' '}
            {underutilSubs.length} underutilized
          </Text>
        </div>

        <div className="fin-ledger-tile">
          <Flex justifyContent="space-between" alignItems="center">
            <Text variant="caption-2" color="secondary">MONTHLY RUN-RATE FORECAST</Text>
            <Label size="xs" theme={forecastPctOfBudget > 95 ? 'danger' : 'info'}>
              {formatPct(forecastPctOfBudget, 0)} of cap
            </Label>
          </Flex>
          <Text variant="header-1" className="fin-num">
            {formatUsdMicros(overview.monthlyForecastMicros)}
          </Text>
          <Progress
            value={Math.min(100, forecastPctOfBudget)}
            size="xs"
            theme={forecastPctOfBudget > 95 ? 'danger' : forecastPctOfBudget > 80 ? 'warning' : 'success'}
          />
          <Text variant="caption-2" color="secondary" className="fin-num">
            Target budget ${settings.monthlyBudgetCapUsd.toLocaleString()}/mo · cache eff {formatPct(overview.cacheEfficiencyPct)}
          </Text>
        </div>
      </div>

      {/* Main Executive Grid: Cumulative Savings Curve + Optimization Opportunities */}
      <div className="fin-grid-12">
        <div className="fin-col-8">
          <Flex direction="column" gap="spacing-4">
            <div className="fin-surface">
              <div className="fin-surface-head">
                <Flex direction="column" gap="spacing-half">
                  <Text variant="subheader-2">Cumulative Spend vs API-Equivalent Value</Text>
                  <Text variant="caption-2" color="secondary">
                    Gap between curves represents realized subscription savings across the selected {overview.windowDays}-day period
                  </Text>
                </Flex>
                <Button size="s" view="outlined" onClick={() => setScreen('financial')}>
                  Full Financial Breakdown
                  <Icon data={ChevronRight} size={14} />
                </Button>
              </div>
              <div className="fin-surface-body">
                <FinChart data={cumulativeChart} height={300} empty={dailySeries.length === 0} />
              </div>
            </div>

            <div className="fin-surface">
              <div className="fin-surface-head">
                <Flex direction="column" gap="spacing-half">
                  <Text variant="subheader-2">Subscription Break-Even Scorecard</Text>
                  <Text variant="caption-2" color="secondary">
                    Fixed recurring plans ranked by realized ROI — click any plan for break-even trajectory
                  </Text>
                </Flex>
                <Button size="s" view="flat-secondary" onClick={() => setScreen('subscriptions')}>
                  All {subscriptions.length} Plans
                  <Icon data={ChevronRight} size={14} />
                </Button>
              </div>
              <div className="fin-surface-body">
                <Flex direction="column" gap="spacing-3">
                  {subscriptions
                    .filter((s) => s.subscription.billingMode === 'fixed_recurring')
                    .sort((a, b) => (b.breakEvenRatio ?? 0) - (a.breakEvenRatio ?? 0))
                    .map((sr) => (
                      <Flex
                        key={sr.subscription.id}
                        alignItems="center"
                        justifyContent="space-between"
                        gap="spacing-3"
                        wrap="wrap"
                        style={{
                          cursor: 'pointer',
                          paddingBottom: 'var(--g-spacing-2)',
                          borderBottom: '1px solid var(--g-color-line-generic)',
                        }}
                        onClick={() => openSubscriptionDetail(sr.subscription.id)}
                      >
                        <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 220, flex: 1 }}>
                          <Text variant="body-2">{sr.subscription.name}</Text>
                          <Label size="xs" theme={sr.underutilized ? 'danger' : 'success'}>
                            {sr.breakEvenRatio !== null ? `${sr.breakEvenRatio.toFixed(2)}×` : '—'}
                          </Label>
                        </Flex>
                        <Text variant="caption-2" color="secondary" className="fin-num">
                          {formatUsdMicros(sr.actualExpenditureMicros)} → {formatUsdMicros(sr.apiEquivMicros)}
                        </Text>
                        <Text
                          variant="subheader-1"
                          color={sr.savingsMicros >= 0 ? 'positive' : 'danger'}
                          className="fin-num"
                          style={{ minWidth: 96, textAlign: 'right' }}
                        >
                          {formatUsdMicros(sr.savingsMicros, { signed: true })}
                        </Text>
                      </Flex>
                    ))}
                </Flex>
              </div>
            </div>
          </Flex>
        </div>

        <div className="fin-col-4">
          <div className="fin-surface" style={{ height: '100%' }}>
            <div className="fin-surface-head">
              <Flex alignItems="center" gap="spacing-2">
                <Icon data={Sparkles} size={16} />
                <Text variant="subheader-2">Optimization Opportunities</Text>
              </Flex>
              <Label size="xs" theme="warning">Live Computed</Label>
            </div>
            <div className="fin-surface-body">
              <Flex direction="column" gap="spacing-3">
                {underutilSubs.length > 0 && (
                  <div className="fin-opt-item">
                    <Flex justifyContent="space-between" alignItems="center">
                      <Label size="xs" theme="warning">Underutilized Seats</Label>
                      <Text variant="subheader-1" color="danger" className="fin-num">
                        {formatUsdMicros(underutilMonthlyWasteMicros)}/mo
                      </Text>
                    </Flex>
                    <Text variant="body-2">
                      {underutilSubs.length} fixed subscriptions have negative net savings ({underutilSubs.map((s) => s.subscription.planName).slice(0, 2).join(', ')}).
                    </Text>
                    <Button
                      size="xs"
                      view="outlined"
                      onClick={() => openSubscriptionDetail(underutilSubs[0].subscription.id)}
                    >
                      Inspect Underutilized ROI
                    </Button>
                  </div>
                )}

                {!hasKimiPrice && (
                  <div className="fin-opt-item">
                    <Flex justifyContent="space-between" alignItems="center">
                      <Label size="xs" theme="info">Pricing Gap</Label>
                      <Text variant="caption-2" color="secondary" className="fin-num">
                        {reconciliation.unpricedRequestCount} unpriced reqs
                      </Text>
                    </Flex>
                    <Text variant="body-2">
                      <Text variant="code-inline-1">kimi-k2.5-preview</Text> has no price schedule and is excluded (not zeroed) from savings.
                    </Text>
                    <Button size="xs" view="action" onClick={addKimiPreviewPricing}>
                      Add Custom Rate Live
                    </Button>
                  </div>
                )}

                <div className="fin-opt-item">
                  <Flex justifyContent="space-between" alignItems="center">
                    <Label size="xs" theme="danger">Quota Overflow Risk</Label>
                    <Text variant="caption-2" color="danger" className="fin-num">
                      {overview.approachingExhaustionCount} subs ≥ 85%
                    </Text>
                  </Flex>
                  <Text variant="body-2">
                    ChatGPT Pro (91.8%) and Claude Max 20x (87.4%) risk spilling onto PAYG Direct API rates.
                  </Text>
                  <Button size="xs" view="outlined" onClick={() => setScreen('subscriptions')}>
                    Review Quota Pressure
                  </Button>
                </div>

                {overview.attributionCoveragePct < 98 && (
                  <div className="fin-opt-item">
                    <Flex justifyContent="space-between" alignItems="center">
                      <Label size="xs" theme="normal">Attribution Coverage</Label>
                      <Text variant="caption-2" className="fin-num">
                        {formatPct(overview.attributionCoveragePct)}
                      </Text>
                    </Flex>
                    <Text variant="body-2">
                      Unmapped key hash receives honest unattributed chargeback until bound to a harness.
                    </Text>
                    <Button size="xs" view="outlined" onClick={() => setScreen('credentials')}>
                      Map Client Key
                    </Button>
                  </div>
                )}
              </Flex>
            </div>
          </div>
        </div>
      </div>

      {/* Harness Chargeback & Project / Credvia Cost-Centre Distribution */}
      <div className="fin-grid-12">
        <div className="fin-col-7">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Harness-Level Allocated Spend vs API-Equivalent</Text>
                <Text variant="caption-2" color="secondary">
                  Allocated independently per subscription via Largest Remainder (0-micro residual)
                </Text>
              </Flex>
              <Button size="s" view="flat-secondary" onClick={() => setScreen('harnesses')}>
                Chargeback Matrix
                <Icon data={ChevronRight} size={14} />
              </Button>
            </div>
            <div className="fin-surface-body">
              <FinChart data={harnessSpendChart} height={260} />
            </div>
          </div>
        </div>

        <div className="fin-col-5">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Project & Cost-Centre Share (Credvia Focus)</Text>
                <Text variant="caption-2" color="secondary">
                  Click any harness or project to inspect allocated budget burn
                </Text>
              </Flex>
            </div>
            <div className="fin-surface-body">
              <FinChart data={projectSharePie} height={220} />
              <Flex direction="column" gap="spacing-2" style={{ marginTop: 'var(--g-spacing-3)' }}>
                {projects.slice(0, 4).map((p) => (
                  <Flex
                    key={p.project.id}
                    justifyContent="space-between"
                    alignItems="center"
                    style={{ cursor: 'pointer' }}
                    onClick={() => openHarnessDetail(p.topHarnesses[0]?.harnessId ?? 'claude-code')}
                  >
                    <Flex alignItems="center" gap="spacing-2">
                      <Text variant="body-2">{p.project.displayName}</Text>
                      <Label size="xs" theme="normal">{p.project.costCentre}</Label>
                    </Flex>
                    <Text variant="body-2" className="fin-num">
                      {formatUsdMicros(p.allocatedActualMicros)} ({formatPct(p.budgetUtilizationPct, 0)} budget)
                    </Text>
                  </Flex>
                ))}
              </Flex>
            </div>
          </div>
        </div>
      </div>
    </Flex>
  );
};
