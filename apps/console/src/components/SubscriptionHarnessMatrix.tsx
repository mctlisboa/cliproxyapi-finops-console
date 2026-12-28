import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Flex,
  Icon,
  Label,
  SegmentedRadioGroup,
  Text,
} from '@gravity-ui/uikit';
import { ChevronDown, ChevronUp, Xmark } from '@gravity-ui/icons';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { formatCompactNumber, formatMicrosCurrency, formatPercent } from '@cliproxy-finops/pricing';
import { useConsole } from '../state/consoleStore';
import { ProviderLogo } from './ProviderLogo';

export type MatrixMetricMode = 'allocated' | 'tokens' | 'api_equiv';

interface ModelBreakdownItem {
  modelId: string;
  requests: number;
  tokens: number;
  apiEquivMicros: number;
}

interface OthersMemberItem {
  harnessId: string;
  harnessLabel: string;
  allocatedMicros: number;
  apiEquivMicros: number;
  tokens: number;
  requests: number;
  sharePct: number;
}

interface MatrixCellData {
  subscriptionId: string;
  subscriptionName: string;
  providerId: string;
  subscriptionPlan: string;
  currency: string;
  apiEquivCurrency: string;
  currencyMismatch: boolean;
  allocationMethod: string;
  allocationStatus: 'finalised' | 'provisional';
  wholeSeatActualMicros: number;
  consumerFiltered: boolean;
  harnessId: string;
  harnessLabel: string;
  isOthers?: boolean;
  isUnallocated?: boolean;
  allocatedMicros: number;
  apiEquivMicros: number;
  tokens: number;
  requests: number;
  sharePct: number;
  models: ModelBreakdownItem[];
  members?: OthersMemberItem[];
}

interface MatrixRow {
  subscriptionId: string;
  subscriptionName: string;
  providerId: string;
  subscriptionPlan: string;
  currency: string;
  apiEquivCurrency: string;
  currencyMismatch: boolean;
  allocationMethod: string;
  allocationStatus: 'finalised' | 'provisional';
  wholeSeatActualMicros: number;
  wholeSeatUnallocatedMicros: number;
  cells: Record<string, MatrixCellData>;
  unallocatedMicros: number;
  totalAllocatedMicros: number;
  totalApiEquivMicros: number;
  totalTokens: number;
  totalRequests: number;
}

const MAX_DIRECT_HARNESS_COLS = 4;

export const SubscriptionHarnessMatrix: React.FC = () => {
  const {
    dataMode,
    liveSummary,
    syntheticSnapshot,
    providerId,
    subscriptionId,
    harnessId,
    projectId,
    openSubscription,
    openHarness,
    setSubscriptionId,
    setHarnessId,
    setRoute,
  } = useConsole();

  const [metric, setMetric] = useState<MatrixMetricMode>('allocated');
  const [selectedCell, setSelectedCell] = useState<MatrixCellData | null>(null);
  const [expandedMobileSub, setExpandedMobileSub] = useState<Record<string, boolean>>({});
  const lastFocusedRef = useRef<HTMLElement | null>(null);

  const consumerFiltered =
    (harnessId !== '' && harnessId !== 'all') || (projectId !== '' && projectId !== 'all');

  const closeDrawer = () => {
    setSelectedCell(null);
    window.requestAnimationFrame(() => {
      lastFocusedRef.current?.focus();
    });
  };

  const openCellDrawer = (cell: MatrixCellData, trigger?: HTMLElement | null) => {
    lastFocusedRef.current = trigger ?? (document.activeElement as HTMLElement | null);
    setSelectedCell(cell);
  };

  // Close drawer with Escape key for full keyboard accessibility
  useEffect(() => {
    if (!selectedCell) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedCell]);

  const {
    columns,
    hasOthers,
    rows,
    currencies,
    totalsByCurrency,
    apiCurrencies,
    apiTotalsByCurrency,
    totalTokensByCol,
  } = useMemo(() => {
    const harnessDisplay = new Map<string, string>();
    // UX-02.1 P0: Stable, unit-consistent column ordering (tokens DESC, requests DESC, id ASC).
    // NEVER add tokens to monetary micros!
    const harnessRank = new Map<string, { tokens: number; requests: number }>();

    type RawSubEntry = {
      id: string;
      name: string;
      providerId: string;
      plan: string;
      currency: string;
      apiEquivCurrency: string;
      currencyMismatch: boolean;
      allocationMethod: string;
      allocationStatus: 'finalised' | 'provisional';
      wholeSeatActualMicros: number;
      wholeSeatUnallocatedMicros: number;
      unallocatedMicros: number;
      totalActualMicros: number;
      totalApiEquivMicros: number;
      totalTokens: number;
      totalRequests: number;
      slices: Map<
        string,
        {
          harnessId: string;
          harnessLabel: string;
          allocatedMicros: number;
          apiEquivMicros: number;
          tokens: number;
          requests: number;
          sharePct: number;
          models: ModelBreakdownItem[];
        }
      >;
    };

    const rawSubs: RawSubEntry[] = [];

    if (dataMode === 'live' && liveSummary) {
      for (const s of liveSummary.subscriptions) {
        const cur = s.currency ?? 'USD';
        const apiCur = s.api_equiv_currency ?? cur;
        const slices = new Map<
          string,
          {
            harnessId: string;
            harnessLabel: string;
            allocatedMicros: number;
            apiEquivMicros: number;
            tokens: number;
            requests: number;
            sharePct: number;
            models: ModelBreakdownItem[];
          }
        >();
        for (const a of s.harness_allocations ?? []) {
          const hid = a.harness_id || 'unattributed';
          harnessDisplay.set(hid, hid);
          const rk = harnessRank.get(hid) ?? { tokens: 0, requests: 0 };
          rk.tokens += a.tokens ?? 0;
          rk.requests += a.requests ?? 0;
          harnessRank.set(hid, rk);
          slices.set(hid, {
            harnessId: hid,
            harnessLabel: hid,
            allocatedMicros: a.allocated_micros,
            apiEquivMicros: a.api_equiv_micros,
            tokens: a.tokens ?? 0,
            requests: a.requests ?? 0,
            sharePct: a.share_pct,
            models: (a.models ?? []).map((m) => ({
              modelId: m.model_id,
              requests: m.requests,
              tokens: m.tokens,
              apiEquivMicros: m.api_equiv_micros,
            })),
          });
        }
        // Backend already sets unallocated_micros = 0 when consumerFiltered!
        const scopedUnalloc = consumerFiltered ? 0 : (s.unallocated_micros ?? 0);
        rawSubs.push({
          id: s.id,
          name: s.name,
          providerId: s.provider_id,
          plan: s.plan_name,
          currency: cur,
          apiEquivCurrency: apiCur,
          currencyMismatch: Boolean(s.currency_mismatch),
          allocationMethod: s.allocation_method_used ?? 'api_equivalent',
          allocationStatus: s.allocation_status ?? 'provisional',
          wholeSeatActualMicros: s.subscription_actual_spend_micros ?? s.prorated_fee_micros,
          wholeSeatUnallocatedMicros: s.subscription_unallocated_micros ?? s.unallocated_micros ?? 0,
          unallocatedMicros: scopedUnalloc,
          totalActualMicros: s.prorated_fee_micros,
          totalApiEquivMicros: s.api_equiv_micros,
          totalTokens: s.total_tokens,
          totalRequests: s.requests,
          slices,
        });
      }
    } else {
      // Synthetic dataset: compute exact per-(sub, harness) stats from already-filtered events
      const cellEvents = new Map<
        string,
        {
          tokens: number;
          requests: number;
          apiEquiv: number;
          models: Map<string, ModelBreakdownItem>;
        }
      >();
      for (const e of syntheticSnapshot.filteredEvents) {
        const key = `${e.subscriptionId}\x00${e.harnessId}`;
        let acc = cellEvents.get(key);
        if (!acc) {
          acc = { tokens: 0, requests: 0, apiEquiv: 0, models: new Map() };
          cellEvents.set(key, acc);
        }
        acc.tokens += e.totalTokens;
        acc.requests += 1;
        acc.apiEquiv += e.apiEquivMicros ?? 0;
        let mod = acc.models.get(e.executedModel);
        if (!mod) {
          mod = { modelId: e.executedModel, requests: 0, tokens: 0, apiEquivMicros: 0 };
          acc.models.set(e.executedModel, mod);
        }
        mod.requests += 1;
        mod.tokens += e.totalTokens;
        mod.apiEquivMicros += e.apiEquivMicros ?? 0;
      }

      for (const s of syntheticSnapshot.subscriptions) {
        const cur = s.subscription.currency ?? 'USD';
        const slices = new Map<
          string,
          {
            harnessId: string;
            harnessLabel: string;
            allocatedMicros: number;
            apiEquivMicros: number;
            tokens: number;
            requests: number;
            sharePct: number;
            models: ModelBreakdownItem[];
          }
        >();
        let unalloc = 0;
        for (const a of s.harnessAllocations) {
          if (a.isUnallocated) {
            unalloc += a.allocatedMicros;
            continue;
          }
          const hid = a.key;
          if (harnessId !== 'all' && hid !== harnessId) continue;
          const ev = cellEvents.get(`${s.subscription.id}\x00${hid}`);
          if (projectId !== 'all' && !ev) continue;
          harnessDisplay.set(hid, a.label);
          const tok = ev?.tokens ?? a.tokens;
          const reqs = ev?.requests ?? a.requests;
          const rk = harnessRank.get(hid) ?? { tokens: 0, requests: 0 };
          rk.tokens += tok;
          rk.requests += reqs;
          harnessRank.set(hid, rk);
          const models = ev
            ? Array.from(ev.models.values()).sort((x, y) => y.apiEquivMicros - x.apiEquivMicros).slice(0, 8)
            : [];
          slices.set(hid, {
            harnessId: hid,
            harnessLabel: a.label,
            allocatedMicros: a.allocatedMicros,
            apiEquivMicros: ev?.apiEquiv ?? a.apiEquivMicros,
            tokens: tok,
            requests: reqs,
            sharePct: a.sharePct,
            models,
          });
        }
        const scopedUnalloc = consumerFiltered ? 0 : unalloc;
        const scopedAllocSum = Array.from(slices.values()).reduce((sum, sl) => sum + sl.allocatedMicros, 0);
        if (consumerFiltered && subscriptionId === 'all' && scopedAllocSum === 0 && slices.size === 0) {
          continue;
        }
        rawSubs.push({
          id: s.subscription.id,
          name: s.subscription.name,
          providerId: s.subscription.providerId,
          plan: s.subscription.planName,
          currency: cur,
          apiEquivCurrency: 'USD',
          currencyMismatch: cur !== 'USD' && s.apiEquivMicros > 0,
          allocationMethod: s.allocationMethodUsed,
          allocationStatus: 'finalised',
          wholeSeatActualMicros: s.actualExpenditureMicros,
          wholeSeatUnallocatedMicros: unalloc,
          unallocatedMicros: scopedUnalloc,
          totalActualMicros: consumerFiltered ? scopedAllocSum : s.actualExpenditureMicros,
          totalApiEquivMicros: consumerFiltered
            ? Array.from(slices.values()).reduce((sum, sl) => sum + sl.apiEquivMicros, 0)
            : s.apiEquivMicros,
          totalTokens: consumerFiltered
            ? Array.from(slices.values()).reduce((sum, sl) => sum + sl.tokens, 0)
            : s.totalTokens,
          totalRequests: consumerFiltered
            ? Array.from(slices.values()).reduce((sum, sl) => sum + sl.requests, 0)
            : s.requests,
          slices,
        });
      }
    }

    const sortedHarnesses = Array.from(harnessRank.entries())
      .sort((a, b) => {
        if (b[1].tokens !== a[1].tokens) return b[1].tokens - a[1].tokens;
        if (b[1].requests !== a[1].requests) return b[1].requests - a[1].requests;
        return a[0].localeCompare(b[0]);
      })
      .map(([id]) => ({ id, label: harnessDisplay.get(id) ?? id }));

    const primaryCols = sortedHarnesses.slice(0, MAX_DIRECT_HARNESS_COLS);
    const overflowCols = sortedHarnesses.slice(MAX_DIRECT_HARNESS_COLS);
    const hasOthersCol = overflowCols.length > 0;
    const primaryIds = new Set(primaryCols.map((c) => c.id));

    const builtRows: MatrixRow[] = rawSubs.map((rs) => {
      const cells: Record<string, MatrixCellData> = {};
      for (const col of primaryCols) {
        const sl = rs.slices.get(col.id);
        cells[col.id] = {
          subscriptionId: rs.id,
          subscriptionName: rs.name,
          providerId: rs.providerId,
          subscriptionPlan: rs.plan,
          currency: rs.currency,
          apiEquivCurrency: rs.apiEquivCurrency,
          currencyMismatch: rs.currencyMismatch,
          allocationMethod: rs.allocationMethod,
          allocationStatus: rs.allocationStatus,
          wholeSeatActualMicros: rs.wholeSeatActualMicros,
          consumerFiltered,
          harnessId: col.id,
          harnessLabel: col.label,
          allocatedMicros: sl?.allocatedMicros ?? 0,
          apiEquivMicros: sl?.apiEquivMicros ?? 0,
          tokens: sl?.tokens ?? 0,
          requests: sl?.requests ?? 0,
          sharePct: sl?.sharePct ?? 0,
          models: sl?.models ?? [],
        };
      }
      if (hasOthersCol) {
        let alloc = 0;
        let eq = 0;
        let tok = 0;
        let reqs = 0;
        let share = 0;
        const modMap = new Map<string, ModelBreakdownItem>();
        const members: OthersMemberItem[] = [];
        for (const [hid, sl] of rs.slices.entries()) {
          if (primaryIds.has(hid)) continue;
          alloc += sl.allocatedMicros;
          eq += sl.apiEquivMicros;
          tok += sl.tokens;
          reqs += sl.requests;
          share += sl.sharePct;
          members.push({
            harnessId: hid,
            harnessLabel: sl.harnessLabel,
            allocatedMicros: sl.allocatedMicros,
            apiEquivMicros: sl.apiEquivMicros,
            tokens: sl.tokens,
            requests: sl.requests,
            sharePct: sl.sharePct,
          });
          for (const m of sl.models) {
            const cur = modMap.get(m.modelId) ?? { modelId: m.modelId, requests: 0, tokens: 0, apiEquivMicros: 0 };
            cur.requests += m.requests;
            cur.tokens += m.tokens;
            cur.apiEquivMicros += m.apiEquivMicros;
            modMap.set(m.modelId, cur);
          }
        }
        members.sort((a, b) => b.allocatedMicros - a.allocatedMicros || b.tokens - a.tokens);
        cells.__others__ = {
          subscriptionId: rs.id,
          subscriptionName: rs.name,
          providerId: rs.providerId,
          subscriptionPlan: rs.plan,
          currency: rs.currency,
          apiEquivCurrency: rs.apiEquivCurrency,
          currencyMismatch: rs.currencyMismatch,
          allocationMethod: rs.allocationMethod,
          allocationStatus: rs.allocationStatus,
          wholeSeatActualMicros: rs.wholeSeatActualMicros,
          consumerFiltered,
          harnessId: '__others__',
          harnessLabel: `Others (${members.length || overflowCols.length})`,
          isOthers: true,
          allocatedMicros: alloc,
          apiEquivMicros: eq,
          tokens: tok,
          requests: reqs,
          sharePct: Math.round(share * 10) / 10,
          models: Array.from(modMap.values()).sort((a, b) => b.apiEquivMicros - a.apiEquivMicros).slice(0, 8),
          members,
        };
      }

      const rowAllocatedTotal =
        Object.values(cells).reduce((acc, c) => acc + c.allocatedMicros, 0) + rs.unallocatedMicros;

      return {
        subscriptionId: rs.id,
        subscriptionName: rs.name,
        providerId: rs.providerId,
        subscriptionPlan: rs.plan,
        currency: rs.currency,
        apiEquivCurrency: rs.apiEquivCurrency,
        currencyMismatch: rs.currencyMismatch,
        allocationMethod: rs.allocationMethod,
        allocationStatus: rs.allocationStatus,
        wholeSeatActualMicros: rs.wholeSeatActualMicros,
        wholeSeatUnallocatedMicros: rs.wholeSeatUnallocatedMicros,
        cells,
        unallocatedMicros: rs.unallocatedMicros,
        totalAllocatedMicros: consumerFiltered ? rowAllocatedTotal : (rowAllocatedTotal > 0 ? rowAllocatedTotal : rs.totalActualMicros),
        totalApiEquivMicros: rs.totalApiEquivMicros,
        totalTokens: rs.totalTokens,
        totalRequests: rs.totalRequests,
      };
    });

    // Separate billing-currency totals for Allocated Cost AND API-quote-currency totals for API-Equiv!
    const currencyOrder: string[] = [];
    const perCur: Record<string, { cols: Record<string, number>; unallocated: number; totalAllocated: number }> = {};
    const apiCurOrder: string[] = [];
    const perApiCur: Record<string, { cols: Record<string, number>; totalApiEquiv: number }> = {};
    const tokTotals: Record<string, number> = { __total__: 0 };

    for (const r of builtRows) {
      if (!perCur[r.currency]) {
        currencyOrder.push(r.currency);
        perCur[r.currency] = { cols: {}, unallocated: 0, totalAllocated: 0 };
      }
      const bucket = perCur[r.currency]!;
      bucket.unallocated += r.unallocatedMicros;
      bucket.totalAllocated += r.totalAllocatedMicros;

      const aCur = r.apiEquivCurrency === 'MIXED' ? 'USD' : r.apiEquivCurrency;
      if (!perApiCur[aCur]) {
        apiCurOrder.push(aCur);
        perApiCur[aCur] = { cols: {}, totalApiEquiv: 0 };
      }
      const apiBucket = perApiCur[aCur]!;
      apiBucket.totalApiEquiv += r.totalApiEquivMicros;

      tokTotals.__total__ = (tokTotals.__total__ ?? 0) + r.totalTokens;

      for (const [colKey, cell] of Object.entries(r.cells)) {
        bucket.cols[colKey] = (bucket.cols[colKey] ?? 0) + cell.allocatedMicros;
        apiBucket.cols[colKey] = (apiBucket.cols[colKey] ?? 0) + cell.apiEquivMicros;
        tokTotals[colKey] = (tokTotals[colKey] ?? 0) + cell.tokens;
      }
    }

    return {
      columns: primaryCols,
      hasOthers: hasOthersCol,
      rows: builtRows,
      currencies: currencyOrder,
      totalsByCurrency: perCur,
      apiCurrencies: apiCurOrder,
      apiTotalsByCurrency: perApiCur,
      totalTokensByCol: tokTotals,
    };
  }, [dataMode, liveSummary, syntheticSnapshot, consumerFiltered, harnessId, projectId, subscriptionId]);

  const allColKeys = useMemo(
    () => [...columns.map((c) => ({ id: c.id, label: c.label })), ...(hasOthers ? [{ id: '__others__', label: 'Others' }] : [])],
    [columns, hasOthers]
  );

  const formatCellValue = (cell: MatrixCellData): string => {
    if (metric === 'tokens') {
      return cell.tokens > 0 ? formatCompactNumber(cell.tokens) : '0';
    }
    if (metric === 'api_equiv') {
      return formatMicrosCurrency(cell.apiEquivMicros, cell.apiEquivCurrency === 'MIXED' ? 'USD' : cell.apiEquivCurrency);
    }
    return formatMicrosCurrency(cell.allocatedMicros, cell.currency);
  };

  const isCellActive = (cell: MatrixCellData): boolean => {
    if (metric === 'tokens') return cell.tokens > 0;
    if (metric === 'api_equiv') return cell.apiEquivMicros > 0;
    return cell.allocatedMicros > 0 || cell.tokens > 0 || cell.requests > 0;
  };

  const handleOpenCellRequests = (cell: MatrixCellData, explicitHarnessId?: string) => {
    setSubscriptionId(cell.subscriptionId);
    if (explicitHarnessId) {
      setHarnessId(explicitHarnessId);
    } else if (!cell.isOthers && !cell.isUnallocated) {
      setHarnessId(cell.harnessId);
    }
    // Preserve active dateRange, providerId, and projectId across drill-down!
    setSelectedCell(null);
    setRoute('requests');
  };

  return (
    <div className="cpa-panel" data-testid="subscription-harness-matrix">
      <div className="cpa-panel-header">
        <Flex direction="column" gap="spacing-half">
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Text variant="subheader-2">Cost by subscription and harness</Text>
            {consumerFiltered && (
              <Label size="xs" theme="info">
                Scoped to filters
              </Label>
            )}
          </Flex>
          <Text variant="caption-2" color="secondary">
            Click any cell to inspect models, requests, pricing provenance, and allocation basis · Currencies stay strictly isolated
          </Text>
        </Flex>
        <SegmentedRadioGroup
          size="s"
          value={metric}
          onUpdate={(v) => setMetric(v as MatrixMetricMode)}
        >
          <SegmentedRadioGroup.Option value="allocated">Allocated Cost</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="tokens">Tokens</SegmentedRadioGroup.Option>
          <SegmentedRadioGroup.Option value="api_equiv">Estimated API</SegmentedRadioGroup.Option>
        </SegmentedRadioGroup>
      </div>

      {rows.length === 0 ? (
        <StateNotice
          kind="empty"
          title="No Subscriptions in Scope"
          description="Register subscriptions, assign upstream accounts, or clear filters to view the Subscription × Harness breakdown."
        />
      ) : (
        <>
          {/* Desktop / Tablet Matrix Table */}
          <div className="cpa-matrix-scroll cpa-matrix-desktop" role="region" aria-label="Subscription by Harness breakdown matrix">
            <table className="cpa-matrix-table">
              <thead>
                <tr>
                  <th scope="col" className="cpa-matrix-th-sub">Subscription</th>
                  {allColKeys.map((c) => (
                    <th key={c.id} scope="col" className="cpa-matrix-th-num">
                      {c.label}
                    </th>
                  ))}
                  {!consumerFiltered && (
                    <th scope="col" className="cpa-matrix-th-num">Unallocated</th>
                  )}
                  <th scope="col" className="cpa-matrix-th-num cpa-matrix-th-total">
                    {consumerFiltered ? 'Scoped Total' : 'Total'}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.subscriptionId}>
                    <th scope="row" className="cpa-matrix-sub-cell">
                      <button
                        type="button"
                        className="cpa-matrix-sub-btn"
                        onClick={() => openSubscription(row.subscriptionId)}
                      >
                        <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                          <ProviderLogo provider={row.providerId} size={18} />
                          <Flex direction="column" style={{ minWidth: 0 }}>
                            <Text variant="body-2" ellipsis>{row.subscriptionName}</Text>
                            <Text variant="caption-2" color="secondary" ellipsis>
                              {row.subscriptionPlan} · {row.currency}
                              {consumerFiltered
                                ? ` · Whole seat ${formatMicrosCurrency(row.wholeSeatActualMicros, row.currency)}`
                                : ''}
                            </Text>
                          </Flex>
                        </Flex>
                      </button>
                    </th>
                    {allColKeys.map((col) => {
                      const cell = row.cells[col.id];
                      if (!cell) {
                        return <td key={col.id} className="cpa-matrix-td-num cpa-mono">—</td>;
                      }
                      const active = isCellActive(cell);
                      const valText = formatCellValue(cell);
                      return (
                        <td key={col.id} className="cpa-matrix-td-num">
                          {active ? (
                            <button
                              type="button"
                              className="cpa-matrix-cell-btn cpa-mono"
                              onClick={(e) => openCellDrawer(cell, e.currentTarget)}
                              aria-label={`${row.subscriptionName} by ${col.label}: ${valText}. Inspect breakdown`}
                            >
                              <span>{valText}</span>
                              {metric === 'allocated' && cell.sharePct > 0 && (
                                <span className="cpa-matrix-share">{Math.round(cell.sharePct)}%</span>
                              )}
                            </button>
                          ) : (
                            <span className="cpa-matrix-zero cpa-mono">{valText}</span>
                          )}
                        </td>
                      );
                    })}
                    {!consumerFiltered && (
                      <td className="cpa-matrix-td-num">
                        {metric === 'allocated' && row.unallocatedMicros > 0 ? (
                          <button
                            type="button"
                            className="cpa-matrix-cell-btn cpa-matrix-cell-warn cpa-mono"
                            onClick={(e) =>
                              openCellDrawer(
                                {
                                  subscriptionId: row.subscriptionId,
                                  subscriptionName: row.subscriptionName,
                                  providerId: row.providerId,
                                  subscriptionPlan: row.subscriptionPlan,
                                  currency: row.currency,
                                  apiEquivCurrency: row.apiEquivCurrency,
                                  currencyMismatch: row.currencyMismatch,
                                  allocationMethod: row.allocationMethod,
                                  allocationStatus: row.allocationStatus,
                                  wholeSeatActualMicros: row.wholeSeatActualMicros,
                                  consumerFiltered: false,
                                  harnessId: 'unallocated',
                                  harnessLabel: 'Unallocated / Idle Capacity',
                                  isUnallocated: true,
                                  allocatedMicros: row.unallocatedMicros,
                                  apiEquivMicros: 0,
                                  tokens: 0,
                                  requests: 0,
                                  sharePct:
                                    row.totalAllocatedMicros > 0
                                      ? Math.round((row.unallocatedMicros * 1000) / row.totalAllocatedMicros) / 10
                                      : 100,
                                  models: [],
                                },
                                e.currentTarget
                              )
                            }
                            aria-label={`${row.subscriptionName} unallocated expenditure: ${formatMicrosCurrency(row.unallocatedMicros, row.currency)}`}
                          >
                            {formatMicrosCurrency(row.unallocatedMicros, row.currency)}
                          </button>
                        ) : (
                          <span className="cpa-matrix-zero cpa-mono">
                            {metric === 'allocated' ? formatMicrosCurrency(0, row.currency) : '—'}
                          </span>
                        )}
                      </td>
                    )}
                    <td className="cpa-matrix-td-num cpa-matrix-td-total cpa-mono">
                      {metric === 'tokens'
                        ? formatCompactNumber(row.totalTokens)
                        : metric === 'api_equiv'
                        ? formatMicrosCurrency(
                            row.totalApiEquivMicros,
                            row.apiEquivCurrency === 'MIXED' ? 'USD' : row.apiEquivCurrency
                          )
                        : formatMicrosCurrency(row.totalAllocatedMicros, row.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {metric === 'tokens' ? (
                  <tr className="cpa-matrix-total-row">
                    <th scope="row" className="cpa-matrix-sub-cell">
                      <Text variant="subheader-1">Total Tokens</Text>
                    </th>
                    {allColKeys.map((col) => (
                      <td key={col.id} className="cpa-matrix-td-num cpa-mono">
                        {formatCompactNumber(totalTokensByCol[col.id] ?? 0)}
                      </td>
                    ))}
                    {!consumerFiltered && <td className="cpa-matrix-td-num cpa-mono">—</td>}
                    <td className="cpa-matrix-td-num cpa-matrix-td-total cpa-mono">
                      {formatCompactNumber(totalTokensByCol.__total__ ?? 0)}
                    </td>
                  </tr>
                ) : metric === 'api_equiv' ? (
                  apiCurrencies.map((cur) => {
                    const bucket = apiTotalsByCurrency[cur]!;
                    return (
                      <tr key={cur} className="cpa-matrix-total-row">
                        <th scope="row" className="cpa-matrix-sub-cell">
                          <Text variant="subheader-1">
                            {apiCurrencies.length > 1 ? `Total API-Equiv (${cur})` : `Total (${cur})`}
                          </Text>
                        </th>
                        {allColKeys.map((col) => (
                          <td key={col.id} className="cpa-matrix-td-num cpa-mono">
                            {formatMicrosCurrency(bucket.cols[col.id] ?? 0, cur)}
                          </td>
                        ))}
                        {!consumerFiltered && <td className="cpa-matrix-td-num cpa-mono">—</td>}
                        <td className="cpa-matrix-td-num cpa-matrix-td-total cpa-mono">
                          {formatMicrosCurrency(bucket.totalApiEquiv, cur)}
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  currencies.map((cur) => {
                    const bucket = totalsByCurrency[cur]!;
                    return (
                      <tr key={cur} className="cpa-matrix-total-row">
                        <th scope="row" className="cpa-matrix-sub-cell">
                          <Text variant="subheader-1">
                            {currencies.length > 1 ? `Total (${cur})` : 'Total'}
                          </Text>
                        </th>
                        {allColKeys.map((col) => (
                          <td key={col.id} className="cpa-matrix-td-num cpa-mono">
                            {formatMicrosCurrency(bucket.cols[col.id] ?? 0, cur)}
                          </td>
                        ))}
                        {!consumerFiltered && (
                          <td className="cpa-matrix-td-num cpa-mono">
                            {formatMicrosCurrency(bucket.unallocated, cur)}
                          </td>
                        )}
                        <td className="cpa-matrix-td-num cpa-matrix-td-total cpa-mono">
                          {formatMicrosCurrency(bucket.totalAllocated, cur)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tfoot>
            </table>
          </div>

          {/* Mobile Expandable Subscription Cards (<= 640px) */}
          <div className="cpa-matrix-mobile" role="region" aria-label="Subscription breakdown cards">
            {rows.map((row) => {
              const isOpen = Boolean(expandedMobileSub[row.subscriptionId]);
              const activeCells = allColKeys
                .map((c) => row.cells[c.id])
                .filter((c): c is MatrixCellData => Boolean(c && isCellActive(c)));
              return (
                <div key={row.subscriptionId} className="cpa-mobile-sub-card">
                  <button
                    type="button"
                    className="cpa-mobile-sub-header"
                    aria-expanded={isOpen}
                    onClick={() =>
                      setExpandedMobileSub((prev) => ({
                        ...prev,
                        [row.subscriptionId]: !prev[row.subscriptionId],
                      }))
                    }
                  >
                    <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0, textAlign: 'left' }}>
                      <ProviderLogo provider={row.providerId} size={18} />
                      <Flex direction="column" gap="spacing-half" style={{ minWidth: 0, textAlign: 'left' }}>
                        <Text variant="body-2" ellipsis>{row.subscriptionName}</Text>
                        <Text variant="caption-2" color="secondary" ellipsis>
                          {row.subscriptionPlan} · {row.currency}
                        </Text>
                      </Flex>
                    </Flex>
                    <Flex alignItems="center" gap="spacing-2">
                      <Text variant="subheader-1" className="cpa-mono">
                        {metric === 'tokens'
                          ? formatCompactNumber(row.totalTokens)
                          : metric === 'api_equiv'
                          ? formatMicrosCurrency(
                              row.totalApiEquivMicros,
                              row.apiEquivCurrency === 'MIXED' ? 'USD' : row.apiEquivCurrency
                            )
                          : formatMicrosCurrency(row.totalAllocatedMicros, row.currency)}
                      </Text>
                      <Icon data={isOpen ? ChevronUp : ChevronDown} size={14} />
                    </Flex>
                  </button>
                  {isOpen && (
                    <div className="cpa-mobile-sub-body">
                      {activeCells.map((cell) => (
                        <button
                          key={cell.harnessId}
                          type="button"
                          className="cpa-mobile-harness-row"
                          onClick={(e) => openCellDrawer(cell, e.currentTarget)}
                        >
                          <Text variant="body-1">{cell.harnessLabel}</Text>
                          <Text variant="body-1" className="cpa-mono">
                            {formatCellValue(cell)}
                          </Text>
                        </button>
                      ))}
                      {!consumerFiltered && row.unallocatedMicros > 0 && metric === 'allocated' && (
                        <Flex justifyContent="space-between" alignItems="center" style={{ padding: '4px 0' }}>
                          <Text variant="caption-2" color="warning">Unallocated / Idle</Text>
                          <Text variant="caption-2" className="cpa-mono" color="warning">
                            {formatMicrosCurrency(row.unallocatedMicros, row.currency)}
                          </Text>
                        </Flex>
                      )}
                      <Button
                        view="outlined"
                        size="xs"
                        onClick={() => openSubscription(row.subscriptionId)}
                      >
                        Inspect Subscription
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {selectedCell && (
        <div
          className="cpa-drawer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`${selectedCell.subscriptionName} × ${selectedCell.harnessLabel} breakdown`}
          onClick={closeDrawer}
        >
          <div className="cpa-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="cpa-drawer-header">
              <Flex direction="column" gap="spacing-half" style={{ minWidth: 0 }}>
                <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
                  <ProviderLogo provider={selectedCell.providerId} size={20} />
                  <Text variant="subheader-2" ellipsis>
                    {selectedCell.subscriptionName} × {selectedCell.harnessLabel}
                  </Text>
                </Flex>
                <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                  <Label size="xs" theme="info">{selectedCell.subscriptionPlan}</Label>
                  <Label size="xs" theme={selectedCell.allocationStatus === 'finalised' ? 'success' : 'info'}>
                    {selectedCell.allocationStatus.toUpperCase()}
                  </Label>
                  <Label size="xs" theme="normal">Basis: {selectedCell.allocationMethod}</Label>
                  {selectedCell.currencyMismatch && (
                    <Label size="xs" theme="warning">
                      Billed {selectedCell.currency} · API quoted {selectedCell.apiEquivCurrency}
                    </Label>
                  )}
                </Flex>
              </Flex>
              <Button view="flat" size="s" onClick={closeDrawer} aria-label="Close cell detail drawer">
                <Icon data={Xmark} size={16} />
              </Button>
            </div>

            <div className="cpa-drawer-body">
              <div className="cpa-kv-grid">
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">
                    {selectedCell.consumerFiltered ? 'Scoped Allocated Spend' : 'Allocated Expenditure'}
                  </Text>
                  <Text variant="subheader-2" className="cpa-mono">
                    {formatMicrosCurrency(selectedCell.allocatedMicros, selectedCell.currency)}
                  </Text>
                  <Text variant="caption-2" color="secondary">
                    {formatPercent(selectedCell.sharePct)} of whole seat ({formatMicrosCurrency(selectedCell.wholeSeatActualMicros, selectedCell.currency)})
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">
                    API-Equivalent Value ({selectedCell.apiEquivCurrency})
                  </Text>
                  <Text variant="subheader-2" className="cpa-mono">
                    {formatMicrosCurrency(
                      selectedCell.apiEquivMicros,
                      selectedCell.apiEquivCurrency === 'MIXED' ? 'USD' : selectedCell.apiEquivCurrency
                    )}
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Total Tokens</Text>
                  <Text variant="subheader-2" className="cpa-mono">
                    {formatCompactNumber(selectedCell.tokens)}
                  </Text>
                </div>
                <div className="cpa-kv-item">
                  <Text variant="caption-2" color="secondary">Requests</Text>
                  <Text variant="subheader-2" className="cpa-mono">
                    {formatCompactNumber(selectedCell.requests)}
                  </Text>
                </div>
              </div>

              {(providerId !== 'all' || projectId !== 'all') && (
                <Text variant="caption-2" color="secondary">
                  Active scope preserved on drill-down:
                  {providerId !== 'all' ? ` Provider=${providerId}` : ''}
                  {projectId !== 'all' ? ` Project=${projectId}` : ''}
                </Text>
              )}

              {/* UX-02.1 P0: Aggregated Others cell exposes explicit member list before drilling down */}
              {selectedCell.isOthers && selectedCell.members && selectedCell.members.length > 0 && (
                <div className="cpa-panel">
                  <Text variant="subheader-1">Member Harnesses in Others</Text>
                  <Text variant="caption-2" color="secondary">
                    Select a specific member harness to inspect its requests without widening scope to all harnesses.
                  </Text>
                  <ConsoleTable
                    data={selectedCell.members}
                    minWidth={360}
                    emptyMessage="No member harnesses."
                    columns={[
                      { id: 'h', name: 'Harness', accessorKey: 'harnessLabel' },
                      {
                        id: 'alloc',
                        name: 'Allocated',
                        cell: (m) => (
                          <span className="cpa-mono">
                            {formatMicrosCurrency(m.allocatedMicros, selectedCell.currency)}
                          </span>
                        ),
                      },
                      {
                        id: 'tok',
                        name: 'Tokens',
                        cell: (m) => <span className="cpa-mono">{formatCompactNumber(m.tokens)}</span>,
                      },
                      {
                        id: 'act',
                        name: 'Drill Down',
                        cell: (m) => (
                          <Flex gap="spacing-1">
                            <Button
                              view="outlined"
                              size="xs"
                              onClick={() => handleOpenCellRequests(selectedCell, m.harnessId)}
                            >
                              Requests
                            </Button>
                            <Button
                              view="flat"
                              size="xs"
                              onClick={() => {
                                setSelectedCell(null);
                                openHarness(m.harnessId);
                              }}
                            >
                              Harness
                            </Button>
                          </Flex>
                        ),
                      },
                    ]}
                  />
                </div>
              )}

              {selectedCell.isUnallocated ? (
                <StateNotice
                  kind="partial"
                  title="Idle / Unallocated Subscription Capacity"
                  description="This subscription incurred period expenditure with no attributed consumer traffic during one or more billing periods. Unallocated spend is preserved explicitly to keep financial reconciliation exact."
                />
              ) : (
                <div className="cpa-panel">
                  <Text variant="subheader-1">Models Executed in This Slice</Text>
                  <ConsoleTable
                    data={selectedCell.models}
                    minWidth={360}
                    emptyMessage="Model-level breakdown is available once usage events are attributed to this slice."
                    columns={[
                      { id: 'model', name: 'Model', cell: (m) => <span className="cpa-mono">{m.modelId}</span> },
                      { id: 'reqs', name: 'Requests', cell: (m) => <span className="cpa-mono">{formatCompactNumber(m.requests)}</span> },
                      { id: 'toks', name: 'Tokens', cell: (m) => <span className="cpa-mono">{formatCompactNumber(m.tokens)}</span> },
                      {
                        id: 'equiv',
                        name: 'API-Equiv',
                        cell: (m) => (
                          <span className="cpa-mono">
                            {formatMicrosCurrency(
                              m.apiEquivMicros,
                              selectedCell.apiEquivCurrency === 'MIXED' ? 'USD' : selectedCell.apiEquivCurrency
                            )}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              )}

              <Flex gap="spacing-2" wrap="wrap">
                {!selectedCell.isUnallocated && !selectedCell.isOthers && (
                  <Button view="action" size="m" onClick={() => handleOpenCellRequests(selectedCell)}>
                    Explore Matching Requests
                  </Button>
                )}
                <Button
                  view="outlined"
                  size="m"
                  onClick={() => {
                    const id = selectedCell.subscriptionId;
                    setSelectedCell(null);
                    openSubscription(id);
                  }}
                >
                  Open Subscription
                </Button>
                {!selectedCell.isOthers && !selectedCell.isUnallocated && (
                  <Button
                    view="outlined"
                    size="m"
                    onClick={() => {
                      const id = selectedCell.harnessId;
                      setSelectedCell(null);
                      openHarness(id);
                    }}
                  >
                    Open Harness
                  </Button>
                )}
              </Flex>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
