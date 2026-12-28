import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Tab,
  TabList,
  TabPanel,
  TabProvider,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ChevronLeft,
  CircleCheck,
  Pause,
  Play,
  Plus,
  TriangleExclamation,
} from '@gravity-ui/icons';
import type { BillingPeriodDTO, QuotaSnapshotDTO } from '@cliproxy-finops/analytics-contracts';
import { ConsoleChart, ConsoleTable, ProvenanceLabel, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatMicrosUsd, formatPercent } from '@cliproxy-finops/pricing';
import { generateLiveTickEvent } from '@cliproxy-finops/synthetic-data';
import { useConsole } from '../state/consoleStore';
import { QuotaWindowsPanel } from '../components/QuotaWindowsPanel';
import { ProviderLogo } from '../components/ProviderLogo';
import { formatRemainingLabel, normalizeQuotaWindow, sortNormalizedWindows } from '../utils/quotaDisplay';

export const LiveActivityScreen: React.FC = () => {
  const { dataMode, liveSSEEvents, syntheticSnapshot, syntheticSchedules } = useConsole();
  const [paused, setPaused] = useState(false);
  const [simTicks, setSimTicks] = useState<Array<Record<string, unknown>>>([]);
  const [bufferedCount, setBufferedCount] = useState(0);
  const frozenLiveRef = useRef<Array<Record<string, unknown>>>([]);
  const liveCountAtPauseRef = useRef<number>(0);

  useEffect(() => {
    if (!paused) {
      frozenLiveRef.current = liveSSEEvents;
      liveCountAtPauseRef.current = liveSSEEvents.length;
      setBufferedCount(0);
    } else if (dataMode === 'live') {
      const delta = Math.max(0, liveSSEEvents.length - liveCountAtPauseRef.current);
      if (delta > 0) setBufferedCount(delta);
    }
  }, [paused, liveSSEEvents, dataMode]);

  useEffect(() => {
    if (dataMode !== 'synthetic') return;
    let seq = 1;
    const timer = window.setInterval(() => {
      if (paused) {
        setBufferedCount((c) => c + 1);
        return;
      }
      const ev = generateLiveTickEvent(seq++, Date.now(), syntheticSchedules);
      setSimTicks((prev) =>
        [
          {
            request_id: ev.requestId,
            requested_at_ms: ev.requestedAtMs,
            provider_id: ev.providerId,
            executed_model: ev.executedModel,
            harness_id: ev.harnessId,
            latency_ms: ev.latencyMs,
            ttft_ms: ev.ttftMs,
            failed: ev.failed,
            http_status: ev.httpStatus,
            total_tokens: ev.totalTokens,
            api_equiv_micros: ev.apiEquivMicros,
          },
          ...prev,
        ].slice(0, 40)
      );
    }, 1800);
    return () => window.clearInterval(timer);
  }, [dataMode, paused, syntheticSchedules]);

  const feedRows = useMemo(() => {
    if (dataMode === 'live') {
      return paused ? frozenLiveRef.current : liveSSEEvents;
    }
    const seeded = syntheticSnapshot.filteredEvents
      .slice(-20)
      .reverse()
      .map((ev) => ({
        request_id: ev.requestId,
        requested_at_ms: ev.requestedAtMs,
        provider_id: ev.providerId,
        executed_model: ev.executedModel,
        harness_id: ev.harnessId,
        latency_ms: ev.latencyMs,
        ttft_ms: ev.ttftMs,
        failed: ev.failed,
        http_status: ev.httpStatus,
        total_tokens: ev.totalTokens,
        api_equiv_micros: ev.apiEquivMicros,
      }));
    return [...simTicks, ...seeded].slice(0, 40);
  }, [dataMode, paused, liveSSEEvents, simTicks, syntheticSnapshot.filteredEvents]);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Text variant="header-2">Live Activity Stream</Text>
            <Label size="xs" theme={paused ? 'warning' : 'success'}>
              {paused
                ? bufferedCount > 0
                  ? `Paused · ${bufferedCount} buffered`
                  : 'Paused'
                : 'Streaming'}
            </Label>
          </Flex>
          <Text variant="body-1" color="secondary">
            {dataMode === 'live'
              ? 'Connected to Analytics Service Server-Sent Events (/api/v1/stream/live)'
              : 'Simulated live request completion feed (zero production proxy traffic consumed)'}
          </Text>
        </Flex>
        <Button view="outlined" size="m" onClick={() => setPaused((p) => !p)} aria-pressed={paused}>
          <Icon data={paused ? Play : Pause} size={14} />
          {paused ? 'Resume Stream' : 'Pause Stream'}
        </Button>
      </Flex>

      <div className="cpa-panel">
        <ConsoleTable
          data={feedRows}
          emptyMessage={dataMode === 'live' ? 'Waiting for live events on SSE stream...' : 'No events yet.'}
          columns={[
            {
              id: 'time',
              name: 'Time',
              cell: (r) => (
                <span className="cpa-mono">
                  {new Date(Number(r.requested_at_ms ?? Date.now())).toLocaleTimeString()}
                </span>
              ),
            },
            { id: 'provider', name: 'Provider', cell: (r) => String(r.provider_id ?? '') },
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
            { id: 'tokens', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(Number(r.total_tokens ?? 0))}</span> },
            { id: 'lat', name: 'Latency', cell: (r) => <span className="cpa-mono">{Number(r.latency_ms ?? 0)}ms</span> },
            {
              id: 'cost',
              name: 'API-Equiv',
              cell: (r) => (
                <span className="cpa-mono">
                  {r.api_equiv_micros == null ? 'Unpriced' : formatMicrosUsd(Number(r.api_equiv_micros))}
                </span>
              ),
            },
          ]}
        />
      </div>
    </Flex>
  );
};

export const SubscriptionsScreen: React.FC = () => {
  const {
    dataMode,
    syntheticSnapshot,
    liveSummary,
    openSubscription,
    analyticsClient,
    refreshLive,
    upsertSyntheticSubscription,
  } = useConsole();

  const [viewMode, setViewMode] = useState<'portfolio' | 'table'>('portfolio');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [subName, setSubName] = useState('');
  const [subProvider, setSubProvider] = useState('claude');
  const [subPlan, setSubPlan] = useState('Claude Max 20x');
  const [subCurrency, setSubCurrency] = useState('USD');
  const [subMonthlyUsd, setSubMonthlyUsd] = useState('200');
  const [subActivatedDate, setSubActivatedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const items = useMemo(() => {
    const nowMs = Date.now();
    if (dataMode === 'live') {
      return (liveSummary?.subscriptions ?? []).map((s) => {
        const normWindows = sortNormalizedWindows(
          (s.quota_snapshots ?? []).map((q) => normalizeQuotaWindow(q, nowMs))
        ).filter((w) => !w.isGenericRateLimit);
        const topQuota = normWindows[0];
        return {
          id: s.id,
          name: s.name,
          providerId: s.provider_id,
          planName: s.plan_name,
          currency: s.currency ?? 'USD',
          apiEquivCurrency: s.api_equiv_currency ?? s.currency ?? 'USD',
          currencyMismatch: Boolean(s.currency_mismatch),
          billingMode: s.billing_mode,
          actualMicros: s.prorated_fee_micros,
          apiEquivMicros: s.api_equiv_micros,
          savingsMicros: s.net_savings_micros,
          breakEvenRatio: s.break_even_ratio,
          requests: s.requests,
          totalTokens: s.total_tokens,
          underutilized: s.underutilized,
          quotaWindows: normWindows,
          highestQuotaPct: topQuota?.utilizationPct ?? null,
          quotaProvenance: (topQuota?.snapshot.provenance ?? 'unknown') as
            | 'provider_reported'
            | 'local_count'
            | 'estimated'
            | 'unknown',
        };
      });
    }
    return syntheticSnapshot.subscriptions.map((s) => {
      const snaps: QuotaSnapshotDTO[] = s.subscription.quotaWindows.map((qw) => ({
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
      }));
      return {
        id: s.subscription.id,
        name: s.subscription.name,
        providerId: s.subscription.providerId,
        planName: s.subscription.planName,
        currency: s.subscription.currency ?? 'USD',
        apiEquivCurrency: 'USD',
        currencyMismatch: (s.subscription.currency ?? 'USD') !== 'USD' && s.apiEquivMicros > 0,
        billingMode: s.subscription.billingMode,
        actualMicros: s.actualExpenditureMicros,
        apiEquivMicros: s.apiEquivMicros,
        savingsMicros: s.savingsMicros as number | null,
        breakEvenRatio: s.actualExpenditureMicros > 0 ? (s.breakEvenRatio ?? 0) : null,
        requests: s.requests,
        totalTokens: s.totalTokens,
        underutilized: s.underutilized,
        quotaWindows: sortNormalizedWindows(snaps.map((q) => normalizeQuotaWindow(q, nowMs))).filter(
          (w) => !w.isGenericRateLimit
        ),
        highestQuotaPct: s.highestQuotaPct,
        quotaProvenance: s.highestQuotaProvenance,
      };
    });
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const handleSaveSubscription = async () => {
    setFormError(null);
    const feeVal = Number(subMonthlyUsd);
    if (!subName.trim()) {
      setFormError('Subscription name is required.');
      return;
    }
    if (!Number.isFinite(feeVal) || feeVal < 0) {
      setFormError('Monthly fee must be a non-negative number.');
      return;
    }
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(subActivatedDate.trim());
    if (!dm) {
      setFormError('Activation date must use YYYY-MM-DD (UTC) format.');
      return;
    }
    const activatedAtMs = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
    setSaving(true);
    const id = `sub-${subName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;
    const feeMicros = Math.round(feeVal * 1_000_000);
    try {
      if (dataMode === 'live') {
        await analyticsClient.upsertSubscription({
          id,
          name: subName.trim(),
          provider_id: subProvider,
          plan_name: subPlan.trim() || 'Custom Plan',
          billing_mode: 'fixed_recurring',
          currency: subCurrency,
          monthly_fee_micros: feeMicros,
          overage_micros: 0,
          billing_frequency: 'monthly',
          billing_anchor_day: Number(dm[3]),
          activated_at_ms: activatedAtMs,
          cost_provenance: 'configured_recurring',
          allocation_method: 'api_equivalent',
          labels: {},
        });
        await refreshLive();
      } else {
        upsertSyntheticSubscription({
          id,
          name: subName.trim(),
          providerId: subProvider,
          planName: subPlan.trim() || 'Custom Plan',
          billingMode: 'fixed_recurring',
          currency: 'USD',
          monthlyFeeMicros: feeMicros,
          overageMicros: 0,
          billingFrequency: 'monthly',
          billingAnchorDay: Number(dm[3]),
          activatedAtMs,
          renewsAtMs: Date.now() + 15 * 86400_000,
          cancelledAtMs: null,
          costProvenance: 'configured_recurring',
          allocationMethod: 'api_equivalent',
          labels: {},
          quotaWindows: [],
        });
      }
      setDialogOpen(false);
      setSubName('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save subscription');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Subscription Portfolio &amp; ROI</Text>
          <Text variant="body-1" color="secondary">
            Multiple seats per provider · Independent per-subscription cost allocation &amp; break-even tracking
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <SegmentedRadioGroup
            size="m"
            value={viewMode}
            onUpdate={(v) => setViewMode(v as 'portfolio' | 'table')}
          >
            <SegmentedRadioGroup.Option value="portfolio">ROI Portfolio</SegmentedRadioGroup.Option>
            <SegmentedRadioGroup.Option value="table">Fleet Table</SegmentedRadioGroup.Option>
          </SegmentedRadioGroup>
          <Button view="action" size="m" onClick={() => setDialogOpen(true)}>
            <Icon data={Plus} size={14} />
            Register Subscription
          </Button>
        </Flex>
      </Flex>

      {items.length === 0 ? (
        <StateNotice
          kind="empty"
          title="No Subscriptions Registered"
          description="Register your AI subscriptions (e.g., Claude Max, ChatGPT Pro) to calculate break-even ratios, savings, and per-harness chargebacks."
          actionLabel="Register Subscription"
          onAction={() => setDialogOpen(true)}
        />
      ) : viewMode === 'portfolio' ? (
        <div className="cpa-grid-3">
          {items.map((sub) => (
            <div key={sub.id} className="cpa-sub-card" onClick={() => openSubscription(sub.id)}>
              <Flex justifyContent="space-between" alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0, flex: 1 }}>
                  <ProviderLogo provider={sub.providerId} size={20} />
                  <Text variant="subheader-2" ellipsis>{sub.name}</Text>
                </Flex>
                <Label
                  className="cpa-no-shrink"
                  theme={
                    sub.currencyMismatch
                      ? 'normal'
                      : sub.underutilized
                      ? 'warning'
                      : (sub.breakEvenRatio ?? 0) >= 1.5
                      ? 'success'
                      : 'info'
                  }
                  size="xs"
                >
                  {sub.billingMode === 'payg_metered'
                    ? 'PAYG'
                    : sub.currencyMismatch
                    ? 'FX Mismatch'
                    : sub.breakEvenRatio == null
                    ? 'Undefined ($0)'
                    : `${sub.breakEvenRatio.toFixed(2)}x ROI`}
                </Label>
              </Flex>
              <Text variant="caption-2" color="secondary" ellipsis>{sub.planName} · {sub.providerId}</Text>
              <div className="cpa-kv-grid">
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Actual</Text>
                  <Text variant="body-2" className="cpa-mono">{formatMicrosCurrency(sub.actualMicros, sub.currency)}</Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">API-Equiv</Text>
                  <Text variant="body-2" className="cpa-mono">{formatMicrosCurrency(sub.apiEquivMicros, sub.apiEquivCurrency === 'MIXED' ? 'USD' : sub.apiEquivCurrency)}</Text>
                </div>
                <div className="cpa-kv-item cpa-kv-item-full">
                  <Text variant="caption-2" color="secondary">Net Savings</Text>
                  {sub.currencyMismatch || sub.savingsMicros == null ? (
                    <Text variant="body-2" color="secondary">FX separated</Text>
                  ) : (
                    <Text variant="body-2" className="cpa-mono" color={sub.savingsMicros >= 0 ? 'positive' : 'danger'}>
                      {sub.savingsMicros >= 0 ? '+' : ''}{formatMicrosCurrency(sub.savingsMicros, sub.currency)}
                    </Text>
                  )}
                </div>
                <div className="cpa-kv-item cpa-kv-item-full">
                  <Text variant="caption-2" color="secondary">Remaining Quota</Text>
                  {sub.quotaWindows.length === 0 ? (
                    <Text variant="body-2" color="secondary">Unavailable</Text>
                  ) : (
                    <div className="cpa-quota-chip-list">
                      {sub.quotaWindows.slice(0, 3).map((w) => {
                        const chipTone = w.isExpired
                          ? 'cpa-quota-chip-normal'
                          : w.isStale
                          ? 'cpa-quota-chip-warn'
                          : w.isRejected || (w.remainingPct != null && w.remainingPct <= 15)
                          ? 'cpa-quota-chip-danger'
                          : 'cpa-quota-chip-ok';
                        return (
                          <span key={w.key} className={`cpa-quota-chip ${chipTone}`}>
                            <span className="cpa-quota-chip-name">
                              {w.shortLabel}
                              {w.modelScopeLabel ? ` · ${w.modelScopeLabel}` : ''}
                            </span>
                            <span className="cpa-quota-chip-pct cpa-mono">
                              {formatRemainingLabel(w)}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="cpa-panel">
          <ConsoleTable
            data={items}
            onRowClick={(r) => openSubscription(r.id)}
            emptyMessage="No subscriptions registered."
            columns={[
              {
                id: 'name',
                name: 'Subscription',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                    <ProviderLogo provider={r.providerId} size={18} />
                    <Text variant="body-1" ellipsis>{r.name}</Text>
                  </Flex>
                ),
              },
              { id: 'plan', name: 'Plan', accessorKey: 'planName' },
              { id: 'reqs', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
              { id: 'toks', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.totalTokens)}</span> },
              { id: 'actual', name: 'Actual Spend', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.actualMicros, r.currency)}</span> },
              { id: 'equiv', name: 'API-Equiv', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.apiEquivMicros, r.apiEquivCurrency === 'MIXED' ? 'USD' : r.apiEquivCurrency)}</span> },
              {
                id: 'savings',
                name: 'Net Savings',
                cell: (r) =>
                  r.currencyMismatch || r.savingsMicros == null ? (
                    <Label theme="normal" size="xs">FX mismatch</Label>
                  ) : (
                    <Text variant="body-1" className="cpa-mono" color={r.savingsMicros >= 0 ? 'positive' : 'danger'}>
                      {r.savingsMicros >= 0 ? '+' : ''}{formatMicrosCurrency(r.savingsMicros, r.currency)}
                    </Text>
                  ),
              },
              {
                id: 'status',
                name: 'Efficiency',
                cell: (r) =>
                  r.currencyMismatch ? (
                    <Label theme="normal" size="xs">N/A (FX)</Label>
                  ) : r.breakEvenRatio == null ? (
                    <Label theme="normal" size="xs">Undefined ($0)</Label>
                  ) : (
                    <Label theme={r.underutilized ? 'warning' : 'success'} size="xs">
                      {r.underutilized ? 'Underutilized' : `${r.breakEvenRatio.toFixed(2)}x`}
                    </Label>
                  ),
              },
            ]}
          />
        </div>
      )}

      <Dialog open={dialogOpen} maxWidth="s" onOpenChange={(open) => !open && setDialogOpen(false)}>
        <Dialog.Header caption="Register AI Subscription" />
        <Dialog.Body>
          <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
            {formError && <Alert theme="danger" title={formError} />}
            <TextInput label="Name" placeholder="e.g. Claude Max #3 — Platform" value={subName} onUpdate={setSubName} />
            <Select
              label="Provider"
              value={[subProvider]}
              onUpdate={(v) => setSubProvider(v[0] ?? 'claude')}
              options={[
                { value: 'claude', content: 'Anthropic Claude' },
                { value: 'codex', content: 'OpenAI ChatGPT / Codex' },
                { value: 'gemini', content: 'Google Gemini' },
                { value: 'openrouter', content: 'OpenRouter PAYG' },
              ]}
            />
            <TextInput label="Plan" value={subPlan} onUpdate={setSubPlan} />
            <Select
              label="Billing Currency"
              value={[subCurrency]}
              onUpdate={(v) => setSubCurrency(v[0] ?? 'USD')}
              options={[
                { value: 'USD', content: 'USD ($)' },
                { value: 'EUR', content: 'EUR (€)' },
                { value: 'GBP', content: 'GBP (£)' },
                { value: 'AOA', content: 'AOA (Kz)' },
              ]}
            />
            <TextInput label={`Monthly Fee (${subCurrency})`} type="number" value={subMonthlyUsd} onUpdate={setSubMonthlyUsd} />
            <TextInput label="Activation Date (UTC YYYY-MM-DD)" value={subActivatedDate} onUpdate={setSubActivatedDate} />
          </Flex>
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDialogOpen(false)}
          onClickButtonApply={() => void handleSaveSubscription()}
          textButtonCancel="Cancel"
          textButtonApply={saving ? 'Saving...' : 'Save Subscription'}
        />
      </Dialog>
    </Flex>
  );
};

export const SubscriptionDetailScreen: React.FC = () => {
  const {
    dataMode,
    connection,
    connectionVersion,
    selectedSubscriptionId,
    liveSummary,
    liveSubscriptions,
    syntheticSnapshot,
    syntheticSubscriptions,
    analyticsClient,
    refreshLive,
    resetFilters,
    setRoute,
    openHarness,
  } = useConsole();

  // P0 Fix: NEVER silently fall back to subscriptions[0] when a specific selectedSubscriptionId is hidden by filters!
  const liveSub =
    dataMode === 'live'
      ? selectedSubscriptionId
        ? liveSummary?.subscriptions.find((s) => s.id === selectedSubscriptionId) ?? null
        : liveSummary?.subscriptions[0] ?? null
      : null;

  const hiddenLiveSub =
    dataMode === 'live' && selectedSubscriptionId && !liveSub
      ? liveSubscriptions.find((s) => s.id === selectedSubscriptionId) ?? null
      : null;

  // UX-02.1 P1: Pin open billing dialogs to the validated (server, subscription, currency) captured on open!
  type PinnedBillingTarget = {
    serverVersion: number;
    serverLabel: string;
    subscriptionId: string;
    subscriptionName: string;
    currency: string;
    defaultFeeMicros: number;
  };
  const [pinnedTarget, setPinnedTarget] = useState<PinnedBillingTarget | null>(null);
  const [billingPeriods, setBillingPeriods] = useState<BillingPeriodDTO[]>([]);
  const [chargeDialogOpen, setChargeDialogOpen] = useState(false);
  const [chargeMonth, setChargeMonth] = useState(() => {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
  const [chargeAmountUsd, setChargeAmountUsd] = useState('200.00');
  const [chargeType, setChargeType] = useState<'base_fee' | 'overage' | 'credit'>('base_fee');
  const [chargeNotes, setChargeNotes] = useState('');
  const [chargeIdempotencyKey, setChargeIdempotencyKey] = useState(() => `chg-ui-${Date.now().toString(36)}`);
  const [chargeError, setChargeError] = useState<string | null>(null);
  const [chargeNotice, setChargeNotice] = useState<string | null>(null);
  const [confirmInvoiceOpen, setConfirmInvoiceOpen] = useState(false);
  const [confirmInvoiceMonth, setConfirmInvoiceMonth] = useState(() => {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
  const [confirmInvoiceTotalUsd, setConfirmInvoiceTotalUsd] = useState('200.00');

  const pinnedServerStale = Boolean(pinnedTarget && pinnedTarget.serverVersion !== connectionVersion);

  const capturePinnedTarget = (): PinnedBillingTarget | null => {
    if (!liveSub) return null;
    return {
      serverVersion: connectionVersion,
      serverLabel: connection.serverName || connection.analyticsBaseUrl || connection.proxyBaseUrl || 'Active Server',
      subscriptionId: liveSub.id,
      subscriptionName: liveSub.name,
      currency: liveSub.currency ?? 'USD',
      defaultFeeMicros: liveSub.subscription_actual_spend_micros ?? liveSub.prorated_fee_micros,
    };
  };

  useEffect(() => {
    if (dataMode !== 'live' || !liveSub) {
      setBillingPeriods([]);
      return;
    }
    let cancelled = false;
    analyticsClient
      .listBillingPeriods(liveSub.id)
      .then((res) => {
        if (!cancelled) setBillingPeriods(res.billing_periods ?? []);
      })
      .catch(() => {
        if (!cancelled) setBillingPeriods([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dataMode, liveSub, analyticsClient]);

  const handleRecordConfirmedCharge = async () => {
    if (!pinnedTarget) return;
    if (pinnedTarget.serverVersion !== connectionVersion) {
      setChargeError('Server connection changed while this dialog was open. Close and reopen the dialog on the new server.');
      return;
    }
    setChargeError(null);
    const amt = Number(chargeAmountUsd);
    const m = /^(\d{4})-(\d{2})$/.exec(chargeMonth.trim());
    if (!m) {
      setChargeError('Billing month must use YYYY-MM format (e.g. 2026-02).');
      return;
    }
    if (!Number.isFinite(amt) || amt === 0) {
      setChargeError('Amount must be a non-zero number.');
      return;
    }
    const yr = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const pStart = Date.UTC(yr, mo, 1);
    const pEnd = Date.UTC(yr, mo + 1, 1);
    try {
      const bp = await analyticsClient.createBillingPeriod(pinnedTarget.subscriptionId, {
        period_start_ms: pStart,
        period_end_ms: pEnd,
        status: 'open',
        currency: pinnedTarget.currency,
        base_fee_micros: pinnedTarget.defaultFeeMicros,
        overage_micros: 0,
        confirmed_total_micros: null,
      });
      await analyticsClient.addSubscriptionCharge(bp.id, {
        id: chargeIdempotencyKey,
        charge_type: chargeType,
        provenance: 'confirmed',
        currency: pinnedTarget.currency,
        amount_micros: Math.round(amt * 1_000_000),
        charged_at_ms: pStart,
        notes: chargeNotes.trim() || `Confirmed ${chargeType} for ${chargeMonth}`,
      });
      const updated = await analyticsClient.listBillingPeriods(pinnedTarget.subscriptionId);
      setBillingPeriods(updated.billing_periods ?? []);
      await refreshLive();
      setChargeNotice(
        `Appended confirmed ${chargeType} (${formatMicrosCurrency(Math.round(amt * 1_000_000), pinnedTarget.currency)}) to ${pinnedTarget.subscriptionName} (${chargeMonth}).`
      );
      setChargeDialogOpen(false);
      setPinnedTarget(null);
      setChargeIdempotencyKey(`chg-ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    } catch (err) {
      setChargeError(err instanceof Error ? err.message : 'Failed to record confirmed charge');
    }
  };

  const handleConfirmInvoiceTotal = async () => {
    if (!pinnedTarget) return;
    if (pinnedTarget.serverVersion !== connectionVersion) {
      setChargeError('Server connection changed while this dialog was open. Close and reopen the dialog on the new server.');
      return;
    }
    setChargeError(null);
    const amt = Number(confirmInvoiceTotalUsd);
    const m = /^(\d{4})-(\d{2})$/.exec(confirmInvoiceMonth.trim());
    if (!m || !Number.isFinite(amt) || amt < 0) {
      setChargeError('Provide valid YYYY-MM billing month and non-negative confirmed invoice total.');
      return;
    }
    const yr = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const pStart = Date.UTC(yr, mo, 1);
    const pEnd = Date.UTC(yr, mo + 1, 1);
    try {
      const bp = await analyticsClient.createBillingPeriod(pinnedTarget.subscriptionId, {
        period_start_ms: pStart,
        period_end_ms: pEnd,
        status: 'open',
        currency: pinnedTarget.currency,
        base_fee_micros: Math.round(amt * 1_000_000),
        overage_micros: 0,
        confirmed_total_micros: null,
      });
      await analyticsClient.confirmBillingPeriod(bp.id, Math.round(amt * 1_000_000), 'reconciled');
      const updated = await analyticsClient.listBillingPeriods(pinnedTarget.subscriptionId);
      setBillingPeriods(updated.billing_periods ?? []);
      await refreshLive();
      setChargeNotice(
        `Reconciled invoice total for ${pinnedTarget.subscriptionName} (${confirmInvoiceMonth}) at ${formatMicrosCurrency(Math.round(amt * 1_000_000), pinnedTarget.currency)}.`
      );
      setConfirmInvoiceOpen(false);
      setPinnedTarget(null);
    } catch (err) {
      setChargeError(err instanceof Error ? err.message : 'Failed to confirm invoice total');
    }
  };

  if (dataMode === 'live') {
    if (!liveSub) {
      if (hiddenLiveSub) {
        return (
          <Flex direction="column" gap="spacing-3">
            <Flex alignItems="center" gap="spacing-2" wrap="wrap">
              <Button view="flat" size="m" onClick={() => setRoute('subscriptions')}>
                <Icon data={ChevronLeft} size={16} />
                Subscriptions
              </Button>
              <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                <ProviderLogo provider={hiddenLiveSub.provider_id} size={20} />
                <Text variant="header-2" className="cpa-wrap-anywhere">{hiddenLiveSub.name}</Text>
              </Flex>
              <Label theme="warning" size="s">Hidden by Filters</Label>
            </Flex>
            <StateNotice
              kind="partial"
              title={`Subscription "${hiddenLiveSub.name}" is excluded by the active dashboard filters`}
              description="Billing actions are locked while this subscription is filtered out so invoices and charges can never be applied to a different subscription."
              actionLabel="Reset Filters to View Subscription"
              onAction={resetFilters}
              secondaryActionLabel="Back to Subscriptions"
              onSecondaryAction={() => setRoute('subscriptions')}
            />
          </Flex>
        );
      }
      return (
        <StateNotice
          kind="empty"
          title="Subscription Not Found"
          description="Select or register a subscription in Live Mode to view its break-even metrics and harness allocations."
          actionLabel="Back to Subscriptions"
          onAction={() => setRoute('subscriptions')}
        />
      );
    }
    const allocs = (liveSub.harness_allocations ?? []).map((a) => ({
      key: a.harness_id,
      label: a.harness_id,
      sharePct: a.share_pct,
      allocatedMicros: a.allocated_micros,
      apiEquivMicros: a.api_equiv_micros,
    }));
    const liveQuotas = liveSub.quota_snapshots ?? [];
    return (
      <Flex direction="column" gap="spacing-3">
        <Flex alignItems="flex-start" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Flex direction="column" gap="spacing-1" style={{ minWidth: 0, flex: '1 1 240px' }}>
            <Flex alignItems="center" gap="spacing-2" wrap="wrap" style={{ minWidth: 0 }}>
              <Button view="flat" size="s" onClick={() => setRoute('subscriptions')}>
                <Icon data={ChevronLeft} size={16} />
                Subscriptions
              </Button>
              <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                <ProviderLogo provider={liveSub.provider_id} size={20} />
                <Text variant="header-2" className="cpa-wrap-anywhere">{liveSub.name}</Text>
              </Flex>
            </Flex>
            <Flex alignItems="center" gap="spacing-1" wrap="wrap">
              <Label theme={liveSub.underutilized ? 'warning' : 'success'} size="s">{liveSub.plan_name}</Label>
              <Label theme={liveSub.allocation_status === 'finalised' ? 'success' : 'info'} size="s">
                {(liveSub.allocation_status ?? 'provisional').toUpperCase()}
              </Label>
            </Flex>
          </Flex>
          <Flex gap="spacing-2" wrap="wrap">
            <Button
              view="outlined"
              size="m"
              onClick={() => {
                setPinnedTarget(capturePinnedTarget());
                setChargeError(null);
                setConfirmInvoiceOpen(true);
              }}
            >
              Confirm Invoice Total
            </Button>
            <Button
              view="action"
              size="m"
              onClick={() => {
                setPinnedTarget(capturePinnedTarget());
                setChargeIdempotencyKey(`chg-ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
                setChargeError(null);
                setChargeDialogOpen(true);
              }}
            >
              <Icon data={Plus} size={14} />
              Append Charge / Adjustment
            </Button>
          </Flex>
        </Flex>

        {chargeNotice && <Alert theme="success" title={chargeNotice} />}

        <div className="cpa-metric-strip">
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
            <Text variant="header-2" className="cpa-num">{formatMicrosCurrency(liveSub.prorated_fee_micros, liveSub.currency)}</Text>
            <Text variant="caption-2" color="secondary">
              Confirmed: {formatMicrosCurrency(liveSub.confirmed_spend_micros ?? 0, liveSub.currency)} · Recurring: {formatMicrosCurrency(liveSub.configured_recurring_micros ?? 0, liveSub.currency)}
            </Text>
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE ({liveSub.api_equiv_currency ?? liveSub.currency ?? 'USD'})</Text>
            <Text variant="header-2" className="cpa-num">
              {formatMicrosCurrency(liveSub.api_equiv_micros, liveSub.api_equiv_currency === 'MIXED' ? 'USD' : (liveSub.api_equiv_currency ?? liveSub.currency))}
            </Text>
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">NET SAVINGS</Text>
            {liveSub.currency_mismatch || liveSub.net_savings_micros == null ? (
              <Text variant="header-2" className="cpa-num" color="secondary">FX separated</Text>
            ) : (
              <Text variant="header-2" className="cpa-num" color={liveSub.net_savings_micros >= 0 ? 'positive' : 'danger'}>
                {liveSub.net_savings_micros >= 0 ? '+' : ''}{formatMicrosCurrency(liveSub.net_savings_micros, liveSub.currency)}
              </Text>
            )}
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">BREAK-EVEN</Text>
            <Text variant="header-2" className="cpa-num">
              {liveSub.currency_mismatch
                ? 'N/A (FX)'
                : liveSub.break_even_ratio == null
                ? 'Undefined ($0)'
                : `${liveSub.break_even_ratio.toFixed(2)}x`}
            </Text>
            <Text variant="caption-2" color="secondary">Alloc: {liveSub.allocation_method_used ?? 'api_equivalent'}</Text>
          </div>
        </div>
        <div className="cpa-grid-even">
          <div className="cpa-panel">
            <Text variant="subheader-2">Remaining Quota Windows &amp; Provenance</Text>
            <QuotaWindowsPanel
              snapshots={liveQuotas}
              emptyMessage="Unavailable — no live provider-reported quota snapshots observed yet for this seat. Missing allowances are never fabricated from billing cycles or token totals."
            />
          </div>
          <div className="cpa-panel">
            <Text variant="subheader-2">Harness Cost Allocation Share</Text>
            <ConsoleTable
              data={allocs}
              emptyMessage="No harness traffic attributed to this subscription in the active window."
              onRowClick={(r) => openHarness(r.key)}
              columns={[
                { id: 'label', name: 'Harness', accessorKey: 'label' },
                { id: 'share', name: 'Share', cell: (r) => <span className="cpa-mono">{formatPercent(r.sharePct)}</span> },
                { id: 'alloc', name: 'Allocated', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.allocatedMicros, liveSub.currency)}</span> },
                { id: 'equiv', name: 'API-Equiv', cell: (r) => <span className="cpa-mono">{formatMicrosCurrency(r.apiEquivMicros, liveSub.currency)}</span> },
              ]}
            />
          </div>
        </div>

        <div className="cpa-panel">
          <Text variant="subheader-2">Billing Period Ledger &amp; Confirmed Charges</Text>
          <ConsoleTable
            data={billingPeriods}
            emptyMessage="No confirmed billing periods recorded yet (falling back to calendar-accurate configured recurring fees)."
            columns={[
              {
                id: 'period',
                name: 'Billing Period (UTC)',
                cell: (r) => (
                  <span className="cpa-mono">
                    {new Date(r.period_start_ms).toISOString().slice(0, 10)} → {new Date(r.period_end_ms).toISOString().slice(0, 10)}
                  </span>
                ),
              },
              { id: 'status', name: 'Status', cell: (r) => <Label theme={r.status === 'closed' ? 'success' : 'info'} size="xs">{r.status}</Label> },
              {
                id: 'confirmed',
                name: 'Confirmed Charges',
                cell: (r) => (
                  <span className="cpa-mono">
                    {formatMicrosCurrency(r.confirmed_total_micros ?? r.confirmed_charges_sum_micros ?? 0, r.currency)}
                  </span>
                ),
              },
              { id: 'cur', name: 'Currency', accessorKey: 'currency' },
            ]}
          />
        </div>

        <Dialog
          open={confirmInvoiceOpen}
          maxWidth="s"
          onOpenChange={(open) => {
            if (!open) {
              setConfirmInvoiceOpen(false);
              setPinnedTarget(null);
            }
          }}
        >
          <Dialog.Header caption={`Confirm Invoice Total — ${pinnedTarget?.subscriptionName ?? liveSub.name}`} />
          <Dialog.Body>
            <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
              {pinnedTarget && (
                <Text variant="caption-2" color="secondary">
                  Pinned target: {pinnedTarget.subscriptionName} · {pinnedTarget.currency} · {pinnedTarget.serverLabel}
                </Text>
              )}
              {pinnedServerStale && (
                <Alert theme="danger" title="Connection changed" message="Close and reopen this dialog on the new server before confirming an invoice." />
              )}
              {chargeError && <Alert theme="danger" title={chargeError} />}
              <TextInput label="Billing Month (UTC YYYY-MM)" value={confirmInvoiceMonth} onUpdate={setConfirmInvoiceMonth} />
              <TextInput
                label={`Confirmed Invoice Total (${pinnedTarget?.currency ?? liveSub.currency ?? 'USD'})`}
                type="number"
                value={confirmInvoiceTotalUsd}
                onUpdate={setConfirmInvoiceTotalUsd}
              />
            </Flex>
          </Dialog.Body>
          <Dialog.Footer
            onClickButtonCancel={() => {
              setConfirmInvoiceOpen(false);
              setPinnedTarget(null);
            }}
            onClickButtonApply={() => void handleConfirmInvoiceTotal()}
            textButtonCancel="Cancel"
            textButtonApply="Confirm & Reconcile"
            propsButtonApply={{ disabled: pinnedServerStale || !pinnedTarget }}
          />
        </Dialog>

        <Dialog
          open={chargeDialogOpen}
          maxWidth="s"
          onOpenChange={(open) => {
            if (!open) {
              setChargeDialogOpen(false);
              setPinnedTarget(null);
            }
          }}
        >
          <Dialog.Header caption={`Record Confirmed Billing Charge — ${pinnedTarget?.subscriptionName ?? liveSub.name}`} />
          <Dialog.Body>
            <Flex direction="column" gap="spacing-3" className="cpa-dialog-body-stack">
              {pinnedTarget && (
                <Text variant="caption-2" color="secondary">
                  Pinned target: {pinnedTarget.subscriptionName} · {pinnedTarget.currency} · {pinnedTarget.serverLabel}
                </Text>
              )}
              {pinnedServerStale && (
                <Alert theme="danger" title="Connection changed" message="Close and reopen this dialog on the new server before recording a charge." />
              )}
              {chargeError && <Alert theme="danger" title={chargeError} />}
              <TextInput label="Billing Month (UTC YYYY-MM)" value={chargeMonth} onUpdate={setChargeMonth} />
              <Select
                label="Charge Type"
                value={[chargeType]}
                onUpdate={(v) => setChargeType((v[0] ?? 'base_fee') as 'base_fee' | 'overage' | 'credit')}
                options={[
                  { value: 'base_fee', content: 'Base Subscription Invoice' },
                  { value: 'overage', content: 'Confirmed Overage Charge' },
                  { value: 'credit', content: 'Billing Credit (negative amount)' },
                ]}
              />
              <TextInput
                label={`Confirmed Amount (${pinnedTarget?.currency ?? liveSub.currency ?? 'USD'})`}
                type="number"
                value={chargeAmountUsd}
                onUpdate={setChargeAmountUsd}
              />
              <TextInput
                label="Invoice Notes"
                placeholder={`e.g. Invoice ref (${pinnedTarget?.currency ?? liveSub.currency ?? 'USD'})`}
                value={chargeNotes}
                onUpdate={setChargeNotes}
              />
            </Flex>
          </Dialog.Body>
          <Dialog.Footer
            onClickButtonCancel={() => {
              setChargeDialogOpen(false);
              setPinnedTarget(null);
            }}
            onClickButtonApply={() => void handleRecordConfirmedCharge()}
            textButtonCancel="Cancel"
            textButtonApply="Record Confirmed Charge"
            propsButtonApply={{ disabled: pinnedServerStale || !pinnedTarget }}
          />
        </Dialog>
      </Flex>
    );
  }

  // P0 Fix: NEVER silently fall back to syntheticSnapshot.subscriptions[0] when selectedSubscriptionId is filtered out!
  const sub = selectedSubscriptionId
    ? syntheticSnapshot.subscriptions.find((s) => s.subscription.id === selectedSubscriptionId) ?? null
    : syntheticSnapshot.subscriptions[0] ?? null;

  if (!sub) {
    const hiddenSyntheticSub = selectedSubscriptionId
      ? syntheticSubscriptions.find((s) => s.id === selectedSubscriptionId) ?? null
      : null;
    if (hiddenSyntheticSub) {
      return (
        <Flex direction="column" gap="spacing-3">
          <Flex alignItems="center" gap="spacing-2">
            <Button view="flat" size="m" onClick={() => setRoute('subscriptions')}>
              <Icon data={ChevronLeft} size={16} />
              Subscriptions
            </Button>
            <Text variant="header-2">{hiddenSyntheticSub.name}</Text>
            <Label theme="warning" size="s">Hidden by Filters</Label>
          </Flex>
          <StateNotice
            kind="partial"
            title={`Subscription "${hiddenSyntheticSub.name}" is excluded by the active dashboard filters`}
            description="Reset the topbar provider or subscription filter to inspect this subscription."
            actionLabel="Reset Filters to View Subscription"
            onAction={resetFilters}
            secondaryActionLabel="Back to Subscriptions"
            onSecondaryAction={() => setRoute('subscriptions')}
          />
        </Flex>
      );
    }
    return <StateNotice kind="empty" title="No Subscription Selected" description="Select a subscription to inspect." actionLabel="Back to Subscriptions" onAction={() => setRoute('subscriptions')} />;
  }

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" gap="spacing-2" wrap="wrap">
        <Button view="flat" size="m" onClick={() => setRoute('subscriptions')}>
          <Icon data={ChevronLeft} size={16} />
          Subscriptions
        </Button>
        <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
          <ProviderLogo provider={sub.subscription.providerId} size={20} />
          <Text variant="header-2" className="cpa-wrap-anywhere">{sub.subscription.name}</Text>
        </Flex>
        <Label theme={sub.underutilized ? 'warning' : 'success'} size="s">{sub.subscription.planName}</Label>
      </Flex>

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">ACTUAL EXPENDITURE</Text>
          <Text variant="header-2" className="cpa-num">{formatMicrosUsd(sub.actualExpenditureMicros)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT VALUE</Text>
          <Text variant="header-2" className="cpa-num">{formatMicrosUsd(sub.apiEquivMicros)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">NET SAVINGS</Text>
          <Text variant="header-2" className="cpa-num" color={sub.savingsMicros >= 0 ? 'positive' : 'danger'}>
            {sub.savingsMicros >= 0 ? '+' : ''}{formatMicrosUsd(sub.savingsMicros)}
          </Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">BREAK-EVEN</Text>
          <Text variant="header-2" className="cpa-num">
            {sub.breakEvenRatio !== null ? `${sub.breakEvenRatio.toFixed(2)}x` : 'Metered'}
          </Text>
        </div>
      </div>

      <div className="cpa-grid-even">
        <div className="cpa-panel">
          <Text variant="subheader-2">Quota Windows &amp; Provenance</Text>
          <Flex direction="column" gap="spacing-2">
            {sub.subscription.quotaWindows.length === 0 ? (
              <Text variant="body-1" color="secondary">No provider-reported quota windows for this subscription.</Text>
            ) : (
              sub.subscription.quotaWindows.map((qw) => (
                <Flex key={qw.id} direction="column" gap="spacing-half">
                  <Flex justifyContent="space-between" alignItems="center">
                    <Text variant="body-1">{qw.label}</Text>
                    <Flex alignItems="center" gap="spacing-1">
                      <ProvenanceLabel provenance={qw.provenance} />
                      <Text variant="caption-2" className="cpa-mono">
                        {qw.utilizationPct === null ? 'Unknown' : `${Math.round(qw.utilizationPct)}%`}
                      </Text>
                    </Flex>
                  </Flex>
                  <div className="cpa-bar-track">
                    <div
                      className={(qw.utilizationPct ?? 0) >= 85 ? 'cpa-bar-fill-danger' : 'cpa-bar-fill-brand'}
                      style={{ width: `${Math.min(100, qw.utilizationPct ?? 0)}%` }}
                    />
                  </div>
                </Flex>
              ))
            )}
          </Flex>
        </div>

        <div className="cpa-panel">
          <Text variant="subheader-2">Harness Cost Allocation Share</Text>
          <ConsoleTable
            data={sub.harnessAllocations}
            onRowClick={(r) => !r.isUnallocated && openHarness(r.key)}
            columns={[
              { id: 'label', name: 'Harness', accessorKey: 'label' },
              { id: 'share', name: 'Share', cell: (r) => <span className="cpa-mono">{formatPercent(r.sharePct)}</span> },
              { id: 'alloc', name: 'Allocated', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.allocatedMicros)}</span> },
              { id: 'equiv', name: 'API-Equiv', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.apiEquivMicros)}</span> },
            ]}
          />
        </div>
      </div>
    </Flex>
  );
};

function renderIsolatedMoney(
  mixed: boolean,
  micros: number | null | undefined,
  currency: string,
  currencyTotals: Record<string, { allocated_micros?: number; api_equiv_micros?: number; net_savings_micros?: number }> | undefined,
  field: 'allocated_micros' | 'api_equiv_micros' | 'net_savings_micros',
  signed = false
): React.ReactNode {
  if (mixed && currencyTotals && Object.keys(currencyTotals).length > 0) {
    return (
      <Flex gap="spacing-1" wrap="wrap">
        {Object.entries(currencyTotals).map(([cur, vals]) => {
          const v = vals[field] ?? 0;
          return (
            <Label key={cur} size="xs" theme={signed ? (v >= 0 ? 'success' : 'danger') : 'info'}>
              {signed && v >= 0 ? '+' : ''}
              {formatMicrosCurrency(v, cur)}
            </Label>
          );
        })}
      </Flex>
    );
  }
  if (micros == null) return <span className="cpa-mono">—</span>;
  if (signed) {
    return (
      <Text variant="body-1" className="cpa-mono" color={micros >= 0 ? 'positive' : 'danger'}>
        {micros >= 0 ? '+' : ''}
        {formatMicrosCurrency(micros, currency)}
      </Text>
    );
  }
  return <span className="cpa-mono">{formatMicrosCurrency(micros, currency)}</span>;
}

export const HarnessesScreen: React.FC = () => {
  const { dataMode, syntheticSnapshot, liveSummary, openHarness } = useConsole();
  const [tab, setTab] = useState('harnesses');

  const harnessRows = useMemo(() => {
    if (dataMode === 'live') {
      return (liveSummary?.harnesses ?? []).map((h) => ({
        id: h.harness_id,
        name: h.harness_id,
        currency: h.currency ?? 'USD',
        mixed: Boolean(h.mixed_currencies),
        currencyTotals: h.currency_totals,
        requests: h.requests,
        tokens: h.total_tokens,
        allocatedMicros: h.allocated_micros,
        apiEquivMicros: h.api_equiv_micros,
        savingsMicros: h.net_savings_micros,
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
      savingsMicros: h.estimatedSavingsMicros as number | null,
      sharePct: (totAlloc > 0 ? (h.allocatedActualMicros / totAlloc) * 100 : 0) as number | null,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const projectRows = useMemo(() => {
    if (dataMode === 'live') {
      return (liveSummary?.projects ?? []).map((p) => ({
        name: p.project_id,
        team: '—',
        currency: p.currency ?? 'USD',
        mixed: Boolean(p.mixed_currencies),
        currencyTotals: p.currency_totals,
        requests: p.requests,
        allocatedMicros: p.allocated_micros,
        apiEquivMicros: p.api_equiv_micros,
        budgetPct: null as number | null,
      }));
    }
    return syntheticSnapshot.projects.map((r) => ({
      name: r.project.displayName,
      team: `${r.project.team} · ${r.project.costCentre}`,
      currency: 'USD',
      mixed: false,
      currencyTotals: undefined,
      requests: r.requests,
      allocatedMicros: r.allocatedActualMicros as number | null,
      apiEquivMicros: r.apiEquivMicros as number | null,
      budgetPct: r.budgetUtilizationPct,
    }));
  }, [dataMode, liveSummary, syntheticSnapshot]);

  const recon =
    dataMode === 'live'
      ? {
          mixed: Boolean(liveSummary?.overview.mixed_currencies),
          currency: liveSummary?.overview.currency ?? 'USD',
          actual: liveSummary?.reconciliation.actual_spend_micros ?? null,
          allocated: liveSummary?.reconciliation.allocated_micros ?? null,
          unallocated: liveSummary?.reconciliation.unallocated_micros ?? null,
          residual: liveSummary?.reconciliation.residual_micros ?? null,
          ok: liveSummary?.reconciliation.reconciled ?? true,
        }
      : {
          mixed: false,
          currency: 'USD',
          actual: syntheticSnapshot.reconciliation.totalSubscriptionAndPaygActualMicros as number | null,
          allocated: syntheticSnapshot.reconciliation.sumAllocatedAcrossHarnessesMicros as number | null,
          unallocated: syntheticSnapshot.reconciliation.unallocatedIdleMicros as number | null,
          residual: syntheticSnapshot.reconciliation.residualMicros as number | null,
          ok: syntheticSnapshot.reconciliation.reconciled,
        };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex direction="column" gap="spacing-half">
        <Text variant="header-2">Harnesses, Projects &amp; Background Agents</Text>
        <Text variant="body-1" color="secondary">
          Server-side HMAC client key attribution · Zero raw keys persisted · Reconciled chargeback ledger
        </Text>
      </Flex>

      <TabProvider value={tab} onUpdate={setTab}>
        <TabList>
          <Tab value="harnesses">Coding Harnesses</Tab>
          <Tab value="projects">Projects &amp; Budgets</Tab>
          <Tab value="agents">Background Agents</Tab>
        </TabList>

        <TabPanel value="harnesses">
          <div className="cpa-panel" style={{ marginTop: 12 }}>
            <ConsoleTable
              data={harnessRows}
              onRowClick={(r) => openHarness(r.id)}
              emptyMessage="No harness traffic recorded in this time window."
              columns={[
                { id: 'name', name: 'Harness', accessorKey: 'name' },
                { id: 'reqs', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
                { id: 'toks', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.tokens)}</span> },
                { id: 'share', name: 'Cost Share', cell: (r) => <span className="cpa-mono">{r.sharePct == null ? 'Per-FX' : formatPercent(r.sharePct)}</span> },
                { id: 'alloc', name: 'Allocated Actual', cell: (r) => renderIsolatedMoney(r.mixed, r.allocatedMicros, r.currency, r.currencyTotals, 'allocated_micros') },
                { id: 'equiv', name: 'API-Equivalent', cell: (r) => renderIsolatedMoney(r.mixed, r.apiEquivMicros, r.currency, r.currencyTotals, 'api_equiv_micros') },
                {
                  id: 'savings',
                  name: 'Net Savings',
                  cell: (r) => renderIsolatedMoney(r.mixed, r.savingsMicros, r.currency, r.currencyTotals, 'net_savings_micros', true),
                },
              ]}
            />
            <div className="cpa-reconcile-footer">
              <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                <Label theme={recon.ok ? 'success' : 'danger'} size="xs" icon={<Icon data={recon.ok ? CircleCheck : TriangleExclamation} size={12} />}>
                  {recon.ok ? 'RECONCILED' : 'DRIFT'}
                </Label>
                <Text variant="caption-2" className="cpa-mono">
                  {recon.mixed
                    ? 'Reconciled independently per active currency (mixed FX)'
                    : `Allocated: ${formatMicrosCurrency(recon.allocated, recon.currency)} + Unallocated Idle: ${formatMicrosCurrency(recon.unallocated, recon.currency)} = Total Actual: ${formatMicrosCurrency(recon.actual, recon.currency)}`}
                </Text>
              </Flex>
              <Text variant="caption-2" className="cpa-mono" color={recon.ok ? 'positive' : 'danger'}>
                Residual: {recon.mixed ? '0 (All FX)' : formatMicrosCurrency(recon.residual, recon.currency)}
              </Text>
            </div>
          </div>
        </TabPanel>

        <TabPanel value="projects">
          <div className="cpa-panel" style={{ marginTop: 12 }}>
            <ConsoleTable
              data={projectRows}
              emptyMessage="No project attribution data in this window. Map client API keys to projects under Credentials & Keys."
              columns={[
                { id: 'proj', name: 'Project', accessorKey: 'name' },
                { id: 'team', name: 'Team / Cost Centre', accessorKey: 'team' },
                { id: 'reqs', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
                { id: 'alloc', name: 'Allocated Actual', cell: (r) => renderIsolatedMoney(r.mixed, r.allocatedMicros, r.currency, r.currencyTotals, 'allocated_micros') },
                { id: 'equiv', name: 'API-Equiv', cell: (r) => renderIsolatedMoney(r.mixed, r.apiEquivMicros, r.currency, r.currencyTotals, 'api_equiv_micros') },
                {
                  id: 'budget',
                  name: 'Budget Util.',
                  cell: (r) =>
                    r.budgetPct == null ? (
                      <Text variant="caption-2" color="secondary">—</Text>
                    ) : (
                      <Label theme={r.budgetPct > 90 ? 'danger' : r.budgetPct > 70 ? 'warning' : 'success'} size="xs">
                        {formatPercent(r.budgetPct)}
                      </Label>
                    ),
                },
              ]}
            />
          </div>
        </TabPanel>

        <TabPanel value="agents">
          <div className="cpa-panel" style={{ marginTop: 12 }}>
            {dataMode === 'live' ? (
              <StateNotice
                kind="empty"
                title="No Background Agents Configured Yet"
                description="Assign an agent_id when binding client API keys in Credentials & Keys to track autonomous agent consumption separately."
              />
            ) : (
              <ConsoleTable
                data={syntheticSnapshot.agents}
                columns={[
                  { id: 'agent', name: 'Agent', cell: (r) => r.agent.displayName },
                  { id: 'kind', name: 'Kind', cell: (r) => <Label theme="info" size="xs">{r.agent.agentKind}</Label> },
                  { id: 'proj', name: 'Project', accessorKey: 'projectName' },
                  { id: 'harness', name: 'Harness', accessorKey: 'harnessName' },
                  { id: 'reqs', name: 'Requests', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.requests)}</span> },
                  { id: 'alloc', name: 'Allocated Cost', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.allocatedActualMicros)}</span> },
                ]}
              />
            )}
          </div>
        </TabPanel>
      </TabProvider>
    </Flex>
  );
};

export const HarnessDetailScreen: React.FC = () => {
  const { dataMode, selectedHarnessId, liveSummary, syntheticSnapshot, resetFilters, setRoute } = useConsole();

  if (dataMode === 'live') {
    const lh = selectedHarnessId
      ? liveSummary?.harnesses.find((x) => x.harness_id === selectedHarnessId) ?? null
      : liveSummary?.harnesses[0] ?? null;
    if (!lh) {
      return (
        <StateNotice
          kind={selectedHarnessId ? 'partial' : 'empty'}
          title={selectedHarnessId ? `Harness "${selectedHarnessId}" is not in the active filter scope` : 'Harness Not Found'}
          description="No live telemetry matches this harness under the current filters."
          actionLabel={selectedHarnessId ? 'Reset Filters' : 'Back to Harnesses'}
          onAction={selectedHarnessId ? resetFilters : () => setRoute('harnesses')}
          secondaryActionLabel={selectedHarnessId ? 'Back to Harnesses' : undefined}
          onSecondaryAction={selectedHarnessId ? () => setRoute('harnesses') : undefined}
        />
      );
    }
    return (
      <Flex direction="column" gap="spacing-3">
        <Flex alignItems="center" gap="spacing-2">
          <Button view="flat" size="m" onClick={() => setRoute('harnesses')}>
            <Icon data={ChevronLeft} size={16} />
            Harnesses
          </Button>
          <Text variant="header-2">{lh.harness_id}</Text>
          <Label theme="info" size="s">{lh.harness_id === 'unattributed' ? 'unattributed' : 'explicit'}</Label>
          {lh.mixed_currencies && <Label theme="warning" size="s">Mixed Currencies</Label>}
        </Flex>
        <div className="cpa-metric-strip">
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">ALLOCATED ACTUAL</Text>
            <div style={{ marginTop: 4 }}>
              {renderIsolatedMoney(Boolean(lh.mixed_currencies), lh.allocated_micros, lh.currency ?? 'USD', lh.currency_totals, 'allocated_micros')}
            </div>
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">API-EQUIVALENT</Text>
            <div style={{ marginTop: 4 }}>
              {renderIsolatedMoney(Boolean(lh.mixed_currencies), lh.api_equiv_micros, lh.currency ?? 'USD', lh.currency_totals, 'api_equiv_micros')}
            </div>
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">CACHE EFFICIENCY</Text>
            <Text variant="header-2" className="cpa-num">{formatPercent(lh.cache_hit_pct ?? 0)}</Text>
          </div>
          <div className="cpa-metric-cell">
            <Text variant="caption-2" color="secondary">REQUESTS / ERRORS</Text>
            <Text variant="header-2" className="cpa-num">{lh.requests} / {lh.failed}</Text>
          </div>
        </div>
      </Flex>
    );
  }

  const h = selectedHarnessId
    ? syntheticSnapshot.harnesses.find((x) => x.harness.id === selectedHarnessId) ?? null
    : syntheticSnapshot.harnesses[0] ?? null;
  if (!h) {
    return (
      <StateNotice
        kind={selectedHarnessId ? 'partial' : 'empty'}
        title={selectedHarnessId ? `Harness "${selectedHarnessId}" is excluded by active filters` : 'No Harness Selected'}
        description="Reset active dashboard filters or choose another harness."
        actionLabel={selectedHarnessId ? 'Reset Filters' : 'Back to Harnesses'}
        onAction={selectedHarnessId ? resetFilters : () => setRoute('harnesses')}
        secondaryActionLabel={selectedHarnessId ? 'Back to Harnesses' : undefined}
        onSecondaryAction={selectedHarnessId ? () => setRoute('harnesses') : undefined}
      />
    );
  }

  const modelChart = {
    series: {
      data: [
        {
          type: 'bar-y' as const,
          name: 'API-Equiv ($)',
          data: h.topModels.map((m) => ({ y: m.modelId, x: Math.round(m.apiEquivMicros / 10_000) / 100 })),
        },
      ],
    },
    yAxis: [{ type: 'category' as const, categories: h.topModels.map((m) => m.modelId) }],
    legend: { enabled: false },
  };

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" gap="spacing-2">
        <Button view="flat" size="m" onClick={() => setRoute('harnesses')}>
          <Icon data={ChevronLeft} size={16} />
          Harnesses
        </Button>
        <Text variant="header-2">{h.harness.displayName}</Text>
        <Label theme="info" size="s">{h.attributionStatus}</Label>
      </Flex>

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">ALLOCATED ACTUAL</Text>
          <Text variant="header-2" className="cpa-num">{formatMicrosUsd(h.allocatedActualMicros)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">API-EQUIVALENT</Text>
          <Text variant="header-2" className="cpa-num">{formatMicrosUsd(h.apiEquivMicros)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">CACHE EFFICIENCY</Text>
          <Text variant="header-2" className="cpa-num">{formatPercent(h.cacheEfficiencyPct)}</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">P95 LATENCY</Text>
          <Text variant="header-2" className="cpa-num">{Math.round(h.p95LatencyMs)}ms</Text>
        </div>
      </div>

      <div className="cpa-grid-even">
        <div className="cpa-panel">
          <Text variant="subheader-2">Top Models Consumed (API-Equiv USD)</Text>
          <ConsoleChart data={modelChart} height={220} />
        </div>
        <div className="cpa-panel">
          <Text variant="subheader-2">Subscription Allocation Breakdown</Text>
          <ConsoleTable
            data={h.subscriptionBreakdown}
            columns={[
              { id: 'sub', name: 'Subscription', accessorKey: 'subscriptionName' },
              { id: 'tok', name: 'Tokens', cell: (r) => <span className="cpa-mono">{formatCompactNumber(r.tokens)}</span> },
              { id: 'alloc', name: 'Allocated', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.allocatedMicros)}</span> },
              { id: 'equiv', name: 'API-Equiv', cell: (r) => <span className="cpa-mono">{formatMicrosUsd(r.apiEquivMicros)}</span> },
            ]}
          />
        </div>
      </div>
    </Flex>
  );
};
