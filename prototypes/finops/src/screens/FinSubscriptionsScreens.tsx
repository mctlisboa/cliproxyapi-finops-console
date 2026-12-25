import React, { useMemo, useState } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import {
  Alert,
  Button,
  Dialog,
  Divider,
  Flex,
  Icon,
  Label,
  Progress,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { ChevronLeft, Pencil } from '@gravity-ui/icons';
import {
  ANCHOR_NOW_MS,
  formatNumber,
  formatPct,
  formatRelativeTime,
  formatTokensCompact,
  formatUsdMicros,
  type AllocationMethod,
  type SubscriptionRollup,
} from '@cliproxy-finops/synthetic-data';
import type { FinOpsStore } from '../state/useFinOpsStore';
import { FinChart } from '../components/FinPrimitives';

export const FinSubscriptionsInventoryScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const { snapshot, openSubscriptionDetail } = store;
  const { subscriptions } = snapshot;

  const highRoi = subscriptions.filter(
    (s) => s.subscription.billingMode === 'fixed_recurring' && !s.underutilized
  );
  const underutil = subscriptions.filter((s) => s.underutilized);
  const payg = subscriptions.filter((s) => s.subscription.billingMode === 'payg_metered');

  const renderCard = (sr: SubscriptionRollup) => {
    const sub = sr.subscription;
    const quota = sr.highestQuotaPct;
    return (
      <div
        key={sub.id}
        className={`fin-sub-card ${sr.underutilized ? 'fin-sub-card-warn' : ''}`}
        onClick={() => openSubscriptionDetail(sub.id)}
      >
        <Flex justifyContent="space-between" alignItems="flex-start" gap="spacing-2">
          <Flex direction="column" gap="spacing-half" style={{ minWidth: 0 }}>
            <Text variant="subheader-1">{sub.name}</Text>
            <Text variant="caption-2" color="secondary">
              {sub.planName} · {sr.accounts.length} account(s)
            </Text>
          </Flex>
          <Label
            size="xs"
            theme={
              sr.underutilized
                ? 'danger'
                : sub.billingMode === 'payg_metered'
                ? 'info'
                : 'success'
            }
          >
            {sr.breakEvenRatio !== null ? `${sr.breakEvenRatio.toFixed(2)}× ROI` : 'PAYG'}
          </Label>
        </Flex>

        <Flex justifyContent="space-between" alignItems="baseline">
          <Flex direction="column" gap="spacing-half">
            <Text variant="caption-2" color="secondary">ACTUAL / API-EQUIV</Text>
            <Text variant="subheader-2" className="fin-num">
              {formatUsdMicros(sr.actualExpenditureMicros)}{' '}
              <Text variant="body-2" color="secondary">→ {formatUsdMicros(sr.apiEquivMicros)}</Text>
            </Text>
          </Flex>
          <Flex direction="column" alignItems="flex-end" gap="spacing-half">
            <Text variant="caption-2" color="secondary">NET SAVINGS</Text>
            <Text
              variant="subheader-2"
              color={sr.savingsMicros >= 0 ? 'positive' : 'danger'}
              className="fin-num"
            >
              {formatUsdMicros(sr.savingsMicros, { signed: true })}
            </Text>
          </Flex>
        </Flex>

        <Divider />

        <Flex direction="column" gap="spacing-1">
          <Flex justifyContent="space-between" alignItems="center">
            <Text variant="caption-2" color="secondary">
              Quota ({sr.highestQuotaProvenance})
            </Text>
            <Text variant="caption-2" className="fin-num">
              {quota !== null ? formatPct(quota) : 'Unknown'}
            </Text>
          </Flex>
          {quota !== null && (
            <Progress
              value={quota}
              size="xs"
              theme={quota >= 90 ? 'danger' : quota >= 80 ? 'warning' : 'success'}
            />
          )}
        </Flex>

        <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-1">
          <Text variant="caption-2" color="secondary" className="fin-num">
            {formatTokensCompact(sr.totalTokens)} tok · {formatNumber(sr.requests)} reqs
          </Text>
          <Text variant="caption-2" color="secondary">
            {sr.breakEvenDayOfPeriod ? `Break-even Day ${sr.breakEvenDayOfPeriod}` : sr.underutilized ? 'Review cancel' : 'Metered'}
          </Text>
        </Flex>
      </div>
    );
  };

  return (
    <Flex direction="column" gap="spacing-5">
      {underutil.length > 0 && (
        <Flex direction="column" gap="spacing-3">
          <Flex alignItems="center" gap="spacing-2">
            <Text variant="subheader-2">Underutilized Subscriptions — Negative Net Savings ({underutil.length})</Text>
            <Label size="xs" theme="warning">Optimization Target</Label>
          </Flex>
          <div className="fin-sub-card-grid">{underutil.map(renderCard)}</div>
        </Flex>
      )}

      <Flex direction="column" gap="spacing-3">
        <Flex alignItems="center" gap="spacing-2">
          <Text variant="subheader-2">High-ROI Fixed Subscriptions ({highRoi.length})</Text>
          <Label size="xs" theme="success">Beating Direct API</Label>
        </Flex>
        <div className="fin-sub-card-grid">{highRoi.map(renderCard)}</div>
      </Flex>

      <Flex direction="column" gap="spacing-3">
        <Flex alignItems="center" gap="spacing-2">
          <Text variant="subheader-2">Pay-As-You-Go Metered Providers ({payg.length})</Text>
          <Label size="xs" theme="info">CI / Overflow / Direct API</Label>
        </Flex>
        <div className="fin-sub-card-grid">{payg.map(renderCard)}</div>
      </Flex>
    </Flex>
  );
};

export const FinSubscriptionDetailScreen: React.FC<{ store: FinOpsStore }> = ({ store }) => {
  const {
    snapshot,
    selectedSubscriptionId,
    setScreen,
    openHarnessDetail,
    updateSubscriptionAllocationMethod,
    updateSubscriptionFee,
  } = store;

  const rollup =
    snapshot.subscriptions.find((s) => s.subscription.id === selectedSubscriptionId) ??
    snapshot.subscriptions[0];

  const [editOpen, setEditOpen] = useState(false);
  const [feeVal, setFeeVal] = useState('');

  const breakEvenChart = useMemo<ChartData>(() => {
    if (!rollup) return { series: { data: [] } };
    const subEvents = snapshot.filteredEvents.filter(
      (e) => e.subscriptionId === rollup.subscription.id
    );
    const byDay = new Map<string, number>();
    for (const d of snapshot.dailySeries) byDay.set(d.dayKey, 0);
    for (const e of subEvents) {
      byDay.set(e.dayKey, (byDay.get(e.dayKey) ?? 0) + (e.apiEquivMicros ?? 0));
    }
    const ordered = Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    let cumEquiv = 0;
    const targetFeeUsd = Number((rollup.actualExpenditureMicros / 1_000_000).toFixed(2));

    return {
      series: {
        data: [
          {
            type: 'area',
            name: 'Cumulative API-Equiv Value (USD)',
            data: ordered.map(([, v], idx) => {
              cumEquiv += v;
              return { x: idx, y: Number((cumEquiv / 1_000_000).toFixed(2)) };
            }),
          },
          {
            type: 'line',
            name: 'Subscription Break-Even Threshold (USD)',
            data: ordered.map((_, idx) => ({ x: idx, y: targetFeeUsd })),
          },
        ],
      },
      xAxis: { type: 'category', categories: ordered.map(([k]) => k.slice(5)) },
      yAxis: [{ title: { text: 'USD' } }],
      legend: { enabled: true },
    };
  }, [rollup, snapshot.dailySeries, snapshot.filteredEvents]);

  if (!rollup) {
    return (
      <Alert
        theme="info"
        title="Subscription not in active filter"
        message="Reset the top provider/project filters to view this subscription."
      />
    );
  }

  const sub = rollup.subscription;

  return (
    <Flex direction="column" gap="spacing-5">
      <Flex justifyContent="space-between" alignItems="center" gap="spacing-3" wrap="wrap">
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <Button size="s" view="outlined" onClick={() => setScreen('subscriptions')}>
            <Icon data={ChevronLeft} size={14} />
            Portfolio
          </Button>
          <Text variant="header-2">{sub.name}</Text>
          <Label size="xs" theme={rollup.underutilized ? 'danger' : 'success'}>
            {rollup.breakEvenRatio !== null ? `${rollup.breakEvenRatio.toFixed(2)}× ROI` : 'PAYG Metered'}
          </Label>
        </Flex>

        <Flex alignItems="center" gap="spacing-2">
          <Select
            size="s"
            width={195}
            value={[sub.allocationMethod]}
            onUpdate={(v) =>
              updateSubscriptionAllocationMethod(sub.id, (v[0] as AllocationMethod) ?? 'api_equivalent')
            }
            options={[
              { value: 'api_equivalent', content: 'Alloc: API-Equivalent' },
              { value: 'tokens', content: 'Alloc: Token Weight' },
              { value: 'requests', content: 'Alloc: Request Weight' },
            ]}
          />
          {sub.billingMode === 'fixed_recurring' && (
            <Button
              size="s"
              view="outlined"
              onClick={() => {
                setFeeVal((sub.monthlyFeeMicros / 1_000_000).toFixed(2));
                setEditOpen(true);
              }}
            >
              <Icon data={Pencil} size={14} />
              Simulate Fee
            </Button>
          )}
        </Flex>
      </Flex>

      <div className="fin-ledger-hero">
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(rollup.actualExpenditureMicros)}</Text>
          <Text variant="caption-2" color="secondary">{sub.costProvenance}</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
          <Text variant="header-2" className="fin-num">{formatUsdMicros(rollup.apiEquivMicros)}</Text>
          <Text variant="caption-2" color="secondary">Pricing coverage {formatPct(rollup.pricingCoveragePct)}</Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">ESTIMATED SAVINGS</Text>
          <Text
            variant="header-2"
            color={rollup.savingsMicros >= 0 ? 'positive' : 'danger'}
            className="fin-num"
          >
            {formatUsdMicros(rollup.savingsMicros, { signed: true })}
          </Text>
          <Text variant="caption-2" color="secondary">
            {rollup.breakEvenDayOfPeriod ? `Reached break-even on Day ${rollup.breakEvenDayOfPeriod}` : 'Not breaking even'}
          </Text>
        </div>
        <div className="fin-ledger-tile">
          <Text variant="caption-2" color="secondary">EFFECTIVE UNIT COST</Text>
          <Text variant="header-2" className="fin-num">
            {formatUsdMicros(rollup.effectiveCostPer1MTokensMicros)}
          </Text>
          <Text variant="caption-2" color="secondary">per 1M tokens · {formatTokensCompact(rollup.totalTokens)} total</Text>
        </div>
      </div>

      <div className="fin-grid-12">
        <div className="fin-col-7">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Text variant="subheader-2">Break-Even Trajectory (Cumulative Value vs Fee)</Text>
            </div>
            <div className="fin-surface-body">
              <FinChart data={breakEvenChart} height={260} />
            </div>
          </div>
        </div>

        <div className="fin-col-5">
          <div className="fin-surface">
            <div className="fin-surface-head">
              <Flex direction="column" gap="spacing-half">
                <Text variant="subheader-2">Harness Cost Allocation ({rollup.allocationMethodUsed})</Text>
                <Text variant="caption-2" color="secondary">
                  Exact Hamilton allocation — reconciles to {formatUsdMicros(rollup.actualExpenditureMicros)}
                </Text>
              </Flex>
            </div>
            <div className="fin-surface-body">
              <Flex direction="column" gap="spacing-3">
                {rollup.harnessAllocations.map((slice) => (
                  <Flex
                    key={slice.key}
                    direction="column"
                    gap="spacing-1"
                    style={{ cursor: slice.isUnallocated ? 'default' : 'pointer' }}
                    onClick={() => !slice.isUnallocated && openHarnessDetail(slice.key)}
                  >
                    <Flex justifyContent="space-between" alignItems="center">
                      <Text variant="body-2">{slice.label}</Text>
                      <Text variant="subheader-1" className="fin-num">
                        {formatUsdMicros(slice.allocatedMicros)} ({formatPct(slice.sharePct)})
                      </Text>
                    </Flex>
                    <Progress value={slice.sharePct} size="xs" theme="info" />
                  </Flex>
                ))}
              </Flex>
            </div>
          </div>
        </div>
      </div>

      <div className="fin-surface">
        <div className="fin-surface-head">
          <Text variant="subheader-2">Quota Windows & Reset Schedule</Text>
        </div>
        <div className="fin-surface-body">
          <Flex direction="column" gap="spacing-3">
            {sub.quotaWindows.map((qw) => (
              <Flex key={qw.id} direction="column" gap="spacing-1">
                <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-2">
                  <Flex alignItems="center" gap="spacing-2">
                    <Text variant="subheader-1">{qw.label}</Text>
                    <Label
                      size="xs"
                      theme={
                        qw.provenance === 'provider_reported'
                          ? 'info'
                          : qw.provenance === 'local_count'
                          ? 'normal'
                          : 'unknown'
                      }
                    >
                      {qw.provenance}
                    </Label>
                  </Flex>
                  <Text variant="body-2" className="fin-num">
                    {qw.utilizationPct !== null ? formatPct(qw.utilizationPct) : 'Unknown'} ·{' '}
                    {qw.resetsAtMs ? `Resets ${formatRelativeTime(qw.resetsAtMs, ANCHOR_NOW_MS)}` : 'No reset data'}
                  </Text>
                </Flex>
                {qw.utilizationPct !== null && (
                  <Progress
                    value={qw.utilizationPct}
                    size="s"
                    theme={qw.utilizationPct >= 90 ? 'danger' : qw.utilizationPct >= 80 ? 'warning' : 'success'}
                  />
                )}
              </Flex>
            ))}
          </Flex>
        </div>
      </div>

      <Dialog open={editOpen} onOpenChange={(o) => { if (!o) setEditOpen(false); }}>
        <Dialog.Header caption={`Simulate Recurring Fee — ${sub.name}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <Text variant="body-2" color="secondary">
              Adjusting this subscription fee updates allocated costs, break-even day, and net savings across the entire FinOps workspace.
            </Text>
            <TextInput label="Monthly Fee (USD)" value={feeVal} onUpdate={setFeeVal} type="number" />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Apply & Reconcile"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setEditOpen(false)}
          onClickButtonApply={() => {
            const v = Number(feeVal);
            if (!Number.isNaN(v) && v >= 0) updateSubscriptionFee(sub.id, v);
            setEditOpen(false);
          }}
        />
      </Dialog>
    </Flex>
  );
};
