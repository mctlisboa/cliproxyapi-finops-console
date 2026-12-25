import React, { useMemo, useState } from 'react';
import type { ChartData } from '@gravity-ui/charts';
import type { ColumnDef } from '@tanstack/react-table';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  Progress,
  Select,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import { ArrowRotateRight, ChevronLeft, Pencil } from '@gravity-ui/icons';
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
import type { OpsStore } from '../state/useOpsStore';
import { OpsChart } from '../components/OpsChartView';
import { OpsTable } from '../components/OpsTable';

export const SubscriptionsInventoryScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const { snapshot, openSubscriptionDetail } = store;
  const { subscriptions } = snapshot;

  const columns = useMemo<ColumnDef<SubscriptionRollup, unknown>[]>(
    () => [
      {
        id: 'name',
        header: 'Subscription',
        accessorFn: (r) => r.subscription.name,
        cell: ({ row }) => (
          <Flex direction="column" gap="spacing-half">
            <Text variant="body-2">{row.original.subscription.name}</Text>
            <Text variant="caption-2" color="secondary">
              {row.original.subscription.planName} · {row.original.accounts.length} acct(s) ·{' '}
              {row.original.subscription.costProvenance === 'confirmed_invoice'
                ? 'Confirmed'
                : row.original.subscription.billingMode === 'payg_metered'
                ? 'PAYG Metered'
                : 'Configured Est.'}
            </Text>
          </Flex>
        ),
      },
      {
        id: 'quota',
        header: 'Peak Quota Pressure',
        accessorFn: (r) => r.highestQuotaPct ?? -1,
        cell: ({ row }) => {
          const pct = row.original.highestQuotaPct;
          const prov = row.original.highestQuotaProvenance;
          if (pct === null) {
            return <Label size="xs" theme="unknown">Unknown Quota</Label>;
          }
          return (
            <Flex direction="column" gap="spacing-1" style={{ minWidth: 140 }}>
              <Flex justifyContent="space-between" alignItems="center">
                <Text variant="caption-2" className="ops-num">{formatPct(pct)}</Text>
                <Label size="xs" theme={prov === 'provider_reported' ? 'info' : 'normal'}>
                  {prov === 'provider_reported' ? 'Provider' : 'Local'}
                </Label>
              </Flex>
              <Progress
                value={pct}
                size="xs"
                theme={pct >= 90 ? 'danger' : pct >= 80 ? 'warning' : 'success'}
              />
            </Flex>
          );
        },
      },
      {
        id: 'requests',
        header: 'Reqs / 429',
        accessorFn: (r) => r.requests,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatNumber(row.original.requests)}{' '}
            <Text variant="caption-2" color={row.original.rateLimitRequests > 15 ? 'warning' : 'secondary'}>
              ({row.original.rateLimitRequests}×429)
            </Text>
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
        id: 'actual',
        header: 'Actual Spend',
        accessorFn: (r) => r.actualExpenditureMicros,
        cell: ({ row }) => (
          <Text variant="body-2" className="ops-num">
            {formatUsdMicros(row.original.actualExpenditureMicros)}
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
        accessorFn: (r) => r.savingsMicros,
        cell: ({ row }) => {
          const sav = row.original.savingsMicros;
          return (
            <Flex alignItems="center" gap="spacing-2">
              <Text
                variant="body-2"
                color={sav > 0 ? 'positive' : sav < 0 ? 'danger' : 'secondary'}
                className="ops-num"
              >
                {formatUsdMicros(sav, { signed: true })}
              </Text>
              {row.original.underutilized && (
                <Label size="xs" theme="warning">Underutil</Label>
              )}
            </Flex>
          );
        },
      },
      {
        id: 'breakeven',
        header: 'ROI / Coverage',
        accessorFn: (r) => r.breakEvenRatio ?? 0,
        cell: ({ row }) => (
          <Text variant="caption-2" color="secondary" className="ops-num">
            {row.original.breakEvenRatio !== null ? `${row.original.breakEvenRatio.toFixed(2)}×` : 'PAYG'} ·{' '}
            {formatPct(row.original.pricingCoveragePct, 0)} cov
          </Text>
        ),
      },
    ],
    []
  );

  const compChart = useMemo<ChartData>(() => {
    const fixed = subscriptions.filter((s) => s.subscription.billingMode === 'fixed_recurring');
    return {
      series: {
        data: [
          {
            type: 'bar-x',
            name: 'Actual Fee (Prorated USD)',
            data: fixed.map((s, i) => ({ x: i, y: Number((s.actualExpenditureMicros / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'API-Equivalent Value (USD)',
            data: fixed.map((s, i) => ({ x: i, y: Number((s.apiEquivMicros / 1_000_000).toFixed(2)) })),
          },
        ],
      },
      xAxis: {
        type: 'category',
        categories: fixed.map((s) => s.subscription.name.split(' — ')[0]),
      },
      yAxis: [{ title: { text: 'USD' } }],
      legend: { enabled: true },
    };
  }, [subscriptions]);

  return (
    <Flex direction="column" gap="spacing-4">
      <div className="ops-panel">
        <div className="ops-panel-header">
          <Flex direction="column" gap="spacing-half">
            <Text variant="subheader-1">Subscription Fleet Inventory ({subscriptions.length})</Text>
            <Text variant="caption-2" color="secondary">
              Click any subscription row to inspect rolling quota windows, bound OAuth accounts, and harness cost allocation
            </Text>
          </Flex>
        </div>
        <OpsTable
          data={subscriptions}
          columns={columns}
          initialSorting={[{ id: 'actual', desc: true }]}
          onRowClick={(r) => openSubscriptionDetail(r.subscription.id)}
          minWidth={960}
        />
      </div>

      <div className="ops-panel">
        <div className="ops-panel-header">
          <Text variant="subheader-1">Fixed Subscriptions: Prorated Fee vs API-Equivalent Value</Text>
        </div>
        <div className="ops-panel-body">
          <OpsChart data={compChart} height={240} />
        </div>
      </div>
    </Flex>
  );
};

export const SubscriptionDetailScreen: React.FC<{ store: OpsStore }> = ({ store }) => {
  const {
    snapshot,
    selectedSubscriptionId,
    setScreen,
    accounts,
    resetAccountCooldown,
    updateSubscriptionAllocationMethod,
    updateSubscriptionFee,
    openHarnessDetail,
  } = store;

  const rollup =
    snapshot.subscriptions.find((s) => s.subscription.id === selectedSubscriptionId) ??
    snapshot.subscriptions[0];

  const [editOpen, setEditOpen] = useState(false);
  const [feeInput, setFeeInput] = useState(
    rollup ? String((rollup.subscription.monthlyFeeMicros / 1_000_000).toFixed(2)) : '0'
  );

  const subDailyChart = useMemo<ChartData>(() => {
    if (!rollup) return { series: { data: [] } };
    const subEvents = snapshot.filteredEvents.filter(
      (e) => e.subscriptionId === rollup.subscription.id
    );
    const byDay = new Map<string, { tokens: number; eq: number; errs: number }>();
    for (const d of snapshot.dailySeries) {
      byDay.set(d.dayKey, { tokens: 0, eq: 0, errs: 0 });
    }
    for (const e of subEvents) {
      const b = byDay.get(e.dayKey);
      if (!b) continue;
      b.tokens += e.totalTokens;
      b.eq += e.apiEquivMicros ?? 0;
      if (e.failed) b.errs += 1;
    }
    const ordered = Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    return {
      series: {
        data: [
          {
            type: 'area',
            name: 'API-Equiv Value (USD)',
            data: ordered.map(([, v], idx) => ({ x: idx, y: Number((v.eq / 1_000_000).toFixed(2)) })),
          },
          {
            type: 'bar-x',
            name: 'Errors / 429',
            data: ordered.map(([, v], idx) => ({ x: idx, y: v.errs })),
          },
        ],
      },
      xAxis: { type: 'category', categories: ordered.map(([k]) => k.slice(5)) },
      yAxis: [{ title: { text: 'USD / Count' } }],
      legend: { enabled: true },
    };
  }, [rollup, snapshot.dailySeries, snapshot.filteredEvents]);

  if (!rollup) {
    return (
      <Alert
        theme="info"
        title="No matching subscription in active filter"
        message="Reset the top provider/subscription filter to view this subscription."
      />
    );
  }

  const sub = rollup.subscription;
  const liveAccounts = accounts.filter((a) => a.subscriptionId === sub.id);

  return (
    <Flex direction="column" gap="spacing-4">
      <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
        <Flex alignItems="center" gap="spacing-2">
          <Button size="s" view="outlined" onClick={() => setScreen('subscriptions')}>
            <Icon data={ChevronLeft} size={14} />
            All Subscriptions
          </Button>
          <Text variant="header-2">{sub.name}</Text>
          <Label size="xs" theme={rollup.underutilized ? 'warning' : 'success'}>
            {rollup.underutilized ? 'Underutilized' : sub.planName}
          </Label>
        </Flex>
        <Flex alignItems="center" gap="spacing-2">
          <Select
            size="s"
            width={190}
            value={[sub.allocationMethod]}
            onUpdate={(vals) =>
              updateSubscriptionAllocationMethod(sub.id, (vals[0] as AllocationMethod) ?? 'api_equivalent')
            }
            options={[
              { value: 'api_equivalent', content: 'Alloc: API-Equivalent' },
              { value: 'tokens', content: 'Alloc: Token Share' },
              { value: 'requests', content: 'Alloc: Request Share' },
            ]}
          />
          {sub.billingMode === 'fixed_recurring' && (
            <Button
              size="s"
              view="outlined"
              onClick={() => {
                setFeeInput((sub.monthlyFeeMicros / 1_000_000).toFixed(2));
                setEditOpen(true);
              }}
            >
              <Icon data={Pencil} size={14} />
              Edit Fee
            </Button>
          )}
        </Flex>
      </Flex>

      <div className="ops-metric-strip">
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(rollup.actualExpenditureMicros)}</Text>
          <Text variant="caption-2" color="secondary">
            {sub.billingMode === 'fixed_recurring'
              ? `${formatUsdMicros(sub.monthlyFeeMicros)}/mo (${sub.costProvenance})`
              : 'Metered PAYG'}
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
          <Text variant="header-2" className="ops-num">{formatUsdMicros(rollup.apiEquivMicros)}</Text>
          <Text variant="caption-2" color="secondary">Pricing coverage {formatPct(rollup.pricingCoveragePct)}</Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">ESTIMATED SAVINGS</Text>
          <Text
            variant="header-2"
            color={rollup.savingsMicros >= 0 ? 'positive' : 'danger'}
            className="ops-num"
          >
            {formatUsdMicros(rollup.savingsMicros, { signed: true })}
          </Text>
          <Text variant="caption-2" color="secondary">
            {rollup.breakEvenRatio !== null
              ? `ROI ${rollup.breakEvenRatio.toFixed(2)}×${
                  rollup.breakEvenDayOfPeriod ? ` · Break-even Day ${rollup.breakEvenDayOfPeriod}` : ' · Below break-even'
                }`
              : 'PAYG baseline'}
          </Text>
        </div>
        <div className="ops-metric-cell">
          <Text variant="caption-2" color="secondary">VOLUME & 429s</Text>
          <Text variant="header-2" className="ops-num">{formatTokensCompact(rollup.totalTokens)}</Text>
          <Text variant="caption-2" color="secondary" className="ops-num">
            {formatNumber(rollup.requests)} reqs · {rollup.rateLimitRequests}×429
          </Text>
        </div>
      </div>

      <div className="ops-grid-2">
        {/* Quota Windows */}
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Quota Windows & Provenance</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-4">
              {sub.quotaWindows.map((qw) => (
                <Flex key={qw.id} direction="column" gap="spacing-2">
                  <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                    <Flex alignItems="center" gap="spacing-2">
                      <Text variant="body-2">{qw.label}</Text>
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
                    <Text variant="subheader-1" className="ops-num">
                      {qw.utilizationPct !== null ? formatPct(qw.utilizationPct) : 'Unknown'}
                    </Text>
                  </Flex>
                  {qw.utilizationPct !== null && (
                    <Progress
                      value={qw.utilizationPct}
                      size="s"
                      theme={qw.utilizationPct >= 90 ? 'danger' : qw.utilizationPct >= 80 ? 'warning' : 'success'}
                    />
                  )}
                  <Flex justifyContent="space-between" wrap="wrap" gap="spacing-2">
                    <Text variant="caption-2" color="secondary">Scope: {qw.modelScope}</Text>
                    <Text variant="caption-2" color="secondary">
                      {qw.resetsAtMs ? `Resets ${formatRelativeTime(qw.resetsAtMs, ANCHOR_NOW_MS)}` : 'No reset info'}
                      {qw.projectedExhaustionMs
                        ? ` · Exhausts ${formatRelativeTime(qw.projectedExhaustionMs, ANCHOR_NOW_MS)}`
                        : ''}
                    </Text>
                  </Flex>
                </Flex>
              ))}
            </Flex>
          </div>
        </div>

        {/* Bound Accounts */}
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Bound Upstream Accounts ({liveAccounts.length})</Text>
          </div>
          <div className="ops-panel-body">
            <Flex direction="column" gap="spacing-3">
              {liveAccounts.map((acct) => (
                <Flex
                  key={acct.id}
                  alignItems="center"
                  justifyContent="space-between"
                  gap="spacing-2"
                  style={{
                    paddingBottom: 'var(--g-spacing-2)',
                    borderBottom: '1px solid var(--g-color-line-generic)',
                  }}
                >
                  <Flex direction="column" gap="spacing-half" style={{ minWidth: 0, flex: 1 }}>
                    <Flex alignItems="center" gap="spacing-2">
                      <Text variant="body-2">{acct.label}</Text>
                      <Label
                        size="xs"
                        theme={
                          acct.status === 'active'
                            ? 'success'
                            : acct.status === 'cooldown'
                            ? 'warning'
                            : 'danger'
                        }
                      >
                        {acct.status}
                      </Label>
                    </Flex>
                    <Text variant="caption-2" color="secondary" className="ops-mono">
                      {acct.authId} · priority:{acct.priority} · weight:{acct.weight} · {acct.accountHash}
                    </Text>
                  </Flex>
                  {acct.status === 'cooldown' && (
                    <Button
                      size="xs"
                      view="outlined-warning"
                      onClick={() => resetAccountCooldown(acct.id)}
                    >
                      <Icon data={ArrowRotateRight} size={12} />
                      Reset Cooldown
                    </Button>
                  )}
                </Flex>
              ))}
            </Flex>
          </div>
        </div>
      </div>

      {/* Harness Allocation Breakdown */}
      <div className="ops-grid-2">
        <div className="ops-panel">
          <div className="ops-panel-header">
            <Text variant="subheader-1">Daily Consumption & Errors</Text>
          </div>
          <div className="ops-panel-body">
            <OpsChart data={subDailyChart} height={220} />
          </div>
        </div>

        <div className="ops-panel">
          <div className="ops-panel-header">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-1">Harness Cost Allocation ({rollup.allocationMethodUsed})</Text>
              <Text variant="caption-2" color="secondary">
                Reconciles to {formatUsdMicros(rollup.actualExpenditureMicros)} (0.00 residual)
              </Text>
            </Flex>
          </div>
          <div className="ops-panel-body">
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
                    <Text variant="body-2" className="ops-num">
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

      <Dialog open={editOpen} onOpenChange={(open) => { if (!open) setEditOpen(false); }}>
        <Dialog.Header caption={`Edit Monthly Fee — ${sub.name}`} />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3">
            <Text variant="body-2" color="secondary">
              Updating the recurring fee immediately recalculates allocated harness costs, savings, and break-even ratios across all screens.
            </Text>
            <TextInput
              label="Monthly USD"
              value={feeInput}
              onUpdate={setFeeInput}
              type="number"
            />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          textButtonApply="Save & Recalculate"
          textButtonCancel="Cancel"
          onClickButtonCancel={() => setEditOpen(false)}
          onClickButtonApply={() => {
            const parsed = Number(feeInput);
            if (!Number.isNaN(parsed) && parsed >= 0) {
              updateSubscriptionFee(sub.id, parsed);
            }
            setEditOpen(false);
          }}
        />
      </Dialog>
    </Flex>
  );
};
