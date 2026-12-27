import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Flex, Icon, Label, Select, Text } from '@gravity-ui/uikit';
import { ArrowsRotateLeft, ShieldCheck } from '@gravity-ui/icons';
import type { QuotaSnapshotDTO } from '@cliproxy-finops/analytics-contracts';
import {
  QuotaRefreshCoordinator,
  detectQuotaProvider,
  resolveCredentialIdentity,
  type CredentialQuotaRefreshResult,
  type ManagementCredentialFile,
} from '@cliproxy-finops/api-client';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { QuotaWindowsPanel } from '../components/QuotaWindowsPanel';
import {
  formatCountdown,
  formatLocalResetTime,
  formatObservationAge,
  normalizeQuotaWindow,
  sortNormalizedWindows,
  type NormalizedQuotaWindow,
} from '../utils/quotaDisplay';

type SeatFleetStatus = 'exhausted' | 'constrained' | 'available' | 'stale' | 'unknown';
type QuotaSortMode = 'remaining_asc' | 'reset_asc' | 'name_asc';

interface FleetSeatRow {
  key: string;
  isSubscription: boolean;
  subscriptionId: string;
  upstreamAccountIds: string[];
  title: string;
  providerId: string;
  planType: string;
  accountLabel: string;
  snapshots: QuotaSnapshotDTO[];
  planWindows: NormalizedQuotaWindow[];
  fiveHourLeft: NormalizedQuotaWindow | null;
  sevenDayLeft: NormalizedQuotaWindow | null;
  monthlyLeft: NormalizedQuotaWindow | null;
  mostConstrained: NormalizedQuotaWindow | null;
  minRemainingPct: number | null;
  nearestResetMs: number | null;
  lastObservedAtMs: number | null;
  fleetStatus: SeatFleetStatus;
  statusLabel: string;
  refreshResult?: CredentialQuotaRefreshResult;
  matchingCredNames: string[];
}

function deriveSeatFleetStatus(
  planWindows: readonly NormalizedQuotaWindow[],
  fiveHour: NormalizedQuotaWindow | null,
  sevenDay: NormalizedQuotaWindow | null,
  monthly: NormalizedQuotaWindow | null
): { status: SeatFleetStatus; label: string } {
  if (planWindows.length === 0) {
    return { status: 'unknown', label: 'Awaiting refresh' };
  }
  const freshValid = planWindows.filter(
    (w) => !w.isExpired && !w.isStale && w.remainingPct !== null
  );
  if (freshValid.length === 0) {
    const anyValid = planWindows.some((w) => w.remainingPct !== null);
    if (!anyValid) return { status: 'unknown', label: 'Unavailable' };
    return { status: 'stale', label: planWindows.every((w) => w.isExpired) ? 'Reset elapsed' : 'Stale (>30m)' };
  }
  const exhausted = freshValid.find((w) => w.isRejected || (w.remainingPct ?? 100) <= 0);
  if (exhausted) {
    return { status: 'exhausted', label: `${exhausted.shortLabel} exhausted` };
  }
  const constrained = freshValid.find((w) => (w.remainingPct ?? 100) <= 25);
  if (constrained) {
    return { status: 'constrained', label: `${constrained.shortLabel} constrained` };
  }
  const hasModelSpecificOnly =
    !fiveHour && !sevenDay && !monthly && freshValid.some((w) => Boolean(w.modelScopeLabel));
  if (hasModelSpecificOnly) {
    return { status: 'available', label: 'Model-specific' };
  }
  return { status: 'available', label: 'Available' };
}

function formatCellWindow(w: NormalizedQuotaWindow | null): React.ReactNode {
  if (!w) return <Text variant="body-1" color="secondary">—</Text>;
  if (w.isExpired) return <Label size="xs" theme="normal">Reset</Label>;
  if (w.remainingPct === null) return <Text variant="body-1" color="secondary">Unavailable</Text>;
  const pct = Math.round(w.remainingPct);
  const theme = w.isStale
    ? 'warning'
    : w.isRejected || pct <= 0
    ? 'danger'
    : pct <= 25
    ? 'warning'
    : 'success';
  return (
    <Label size="xs" theme={theme} className="cpa-mono">
      {pct}%{w.isStale ? ' (stale)' : ''}
    </Label>
  );
}

export const QuotasScreen: React.FC = () => {
  const {
    dataMode,
    accessMode,
    analyticsClient,
    mgmtAdapter,
    mgmtCaps,
    connectionVersion,
    liveHealth,
    liveSubscriptions,
    liveUpstreamAccounts,
    syntheticSnapshot,
    syntheticSubscriptions,
    openSubscription,
    refreshLive,
  } = useConsole();

  const hasAnalytics = accessMode === 'full' || accessMode === 'analytics_only';
  const hasManagement = accessMode === 'full' || accessMode === 'management_only';

  const activeProxyInstanceId = liveHealth?.collectors?.[0]?.proxy_instance_id ?? '';

  const coordinatorRef = useRef<QuotaRefreshCoordinator>(new QuotaRefreshCoordinator());

  const [storedQuotas, setStoredQuotas] = useState<QuotaSnapshotDTO[]>([]);
  const [liveRefreshSnapshots, setLiveRefreshSnapshots] = useState<QuotaSnapshotDTO[]>([]);
  const [refreshResults, setRefreshResults] = useState<Record<string, CredentialQuotaRefreshResult>>({});
  const [mgmtCredentials, setMgmtCredentials] = useState<ManagementCredentialFile[]>([]);
  const [loadingStored, setLoadingStored] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingSeatKey, setRefreshingSeatKey] = useState<string | null>(null);
  const [backfilling, setBackfilling] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>('remaining_asc');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    coordinatorRef.current.clearCache();
    setStoredQuotas([]);
    setLiveRefreshSnapshots([]);
    setRefreshResults({});
    setMgmtCredentials([]);
    setLoadError(null);
    setNotice(null);
  }, [connectionVersion]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const loadStoredQuotas = useCallback(async () => {
    if (dataMode !== 'live' || !hasAnalytics) return;
    setLoadingStored(true);
    setLoadError(null);
    try {
      const res = await analyticsClient.listQuotas();
      const list = res.quotas ?? [];
      setStoredQuotas(list);
      coordinatorRef.current.seedKnownSnapshots(list);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load stored quota snapshots');
    } finally {
      setLoadingStored(false);
    }
  }, [dataMode, hasAnalytics, analyticsClient]);

  // Read-only credential list for per-seat refresh matching when Management is connected
  useEffect(() => {
    if (dataMode !== 'live' || !hasManagement || (!mgmtCaps && accessMode !== 'management_only')) {
      return;
    }
    let cancelled = false;
    mgmtAdapter
      .listCredentials()
      .then((res) => {
        if (!cancelled) {
          setMgmtCredentials((res.files ?? []) as unknown as ManagementCredentialFile[]);
        }
      })
      .catch(() => {
        // Non-fatal: explicit Refresh will retry and surface any error
      });
    return () => {
      cancelled = true;
    };
  }, [dataMode, hasManagement, mgmtCaps, accessMode, mgmtAdapter, connectionVersion]);

  useEffect(() => {
    if (dataMode === 'live' && hasAnalytics) {
      void loadStoredQuotas();
    }
  }, [dataMode, hasAnalytics, loadStoredQuotas]);

  const handleBackfillFromHeaders = async () => {
    if (!hasAnalytics) return;
    setBackfilling(true);
    setNotice(null);
    setLoadError(null);
    try {
      const res = await analyticsClient.runQuotaBackfill(true);
      setNotice(
        `Header backfill ${res.quota_backfill.status}: scanned ${res.quota_backfill.scanned_events} events, reconciled ${res.quota_backfill.inserted_snapshots} snapshots.`
      );
      await loadStoredQuotas();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Quota header backfill failed');
    } finally {
      setBackfilling(false);
    }
  };

  const executeLiveRefresh = async (targetCredNames?: string[], seatKey?: string) => {
    if (dataMode !== 'live' || !hasManagement) return;
    if (seatKey) setRefreshingSeatKey(seatKey);
    else setRefreshingAll(true);
    setNotice(null);
    setLoadError(null);
    try {
      const credsRes = await mgmtAdapter.listCredentials();
      const allFiles = (credsRes.files ?? []) as unknown as ManagementCredentialFile[];
      setMgmtCredentials(allFiles);
      const selectedFiles =
        targetCredNames && targetCredNames.length > 0
          ? allFiles.filter((f) => targetCredNames.includes(f.name))
          : allFiles;

      const results = await coordinatorRef.current.refreshCredentials(
        mgmtAdapter,
        selectedFiles,
        hasAnalytics ? liveUpstreamAccounts : [],
        {
          proxyInstanceId: activeProxyInstanceId,
          force: true,
          concurrency: 3,
        }
      );

      setRefreshResults((prev) => {
        const next = { ...prev };
        for (const r of results) {
          next[r.upstreamAccountId || r.credentialKey] = r;
        }
        return next;
      });

      const freshToPersist: QuotaSnapshotDTO[] = [];
      const displayUpdates: QuotaSnapshotDTO[] = [];
      for (const r of results) {
        displayUpdates.push(...r.snapshots);
        if (r.status === 'ok' && r.freshSnapshots.length > 0) {
          freshToPersist.push(...r.freshSnapshots);
        }
      }

      setLiveRefreshSnapshots((prev) => {
        const map = new Map<string, QuotaSnapshotDTO>();
        const keyOf = (s: QuotaSnapshotDTO) =>
          `${s.upstream_account_id || s.auth_id || s.account_label}|${s.window_kind}|${s.unit_label || 'percent'}|${s.model_scope || '*'}`;
        for (const s of prev) map.set(keyOf(s), s);
        for (const s of displayUpdates) {
          const k = keyOf(s);
          const existing = map.get(k);
          if (!existing || s.observed_at_ms >= existing.observed_at_ms) {
            map.set(k, s);
          }
        }
        return Array.from(map.values());
      });

      let persistedNote = '';
      if (hasAnalytics && freshToPersist.length > 0) {
        const batchRes = await analyticsClient.recordQuotaSnapshotsBatch(freshToPersist);
        await loadStoredQuotas();
        void refreshLive();
        if (batchRes.failed && batchRes.failed > 0) {
          const firstErr = batchRes.errors?.[0]?.error ?? 'validation error';
          setLoadError(
            `Persisted ${batchRes.recorded} snapshot(s), but ${batchRes.failed} failed (${firstErr}).`
          );
        } else {
          persistedNote = ` Persisted ${batchRes.recorded} sanitized snapshot(s) to Analytics.`;
        }
      } else if (!hasAnalytics) {
        persistedNote = ' Displayed directly from Proxy Management (zero Analytics writes in Management-only mode).';
      }

      const okCount = results.filter((r) => r.status === 'ok').length;
      const emptyCount = results.filter((r) => r.outcome === 'empty_response').length;
      const errCount = results.filter((r) => r.status === 'error').length;
      setNotice(
        `Refreshed ${results.length} credential(s): ${okCount} ok${emptyCount > 0 ? ` (${emptyCount} empty)` : ''}, ${errCount} failed.${persistedNote}`
      );
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Live provider quota refresh failed');
    } finally {
      setRefreshingAll(false);
      setRefreshingSeatKey(null);
    }
  };

  // Merge all stored + live refreshed snapshots (latest observed_at wins per account/window/unit/scope)
  const mergedSnapshots = useMemo<QuotaSnapshotDTO[]>(() => {
    if (dataMode === 'synthetic') {
      const out: QuotaSnapshotDTO[] = [];
      for (const s of syntheticSnapshot.subscriptions) {
        for (const qw of s.subscription.quotaWindows) {
          out.push({
            upstream_account_id: `acct-${s.subscription.id}`,
            subscription_id: s.subscription.id,
            subscription_name: s.subscription.name,
            provider_id: s.subscription.providerId,
            account_label: s.subscription.name,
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
          });
        }
      }
      return out;
    }

    const byKey = new Map<string, QuotaSnapshotDTO>();
    const consider = (q: QuotaSnapshotDTO) => {
      const acctKey = q.upstream_account_id || `${q.provider_id || ''}:${q.auth_id || q.auth_index || q.account_label || ''}`;
      const key = `${acctKey}|${q.window_kind}|${q.unit_label || 'percent'}|${q.model_scope || '*'}`;
      const prev = byKey.get(key);
      if (!prev || q.observed_at_ms >= prev.observed_at_ms) {
        byKey.set(key, q);
      }
    };
    for (const q of storedQuotas) consider(q);
    for (const q of liveRefreshSnapshots) consider(q);
    return Array.from(byKey.values());
  }, [dataMode, syntheticSnapshot, storedQuotas, liveRefreshSnapshots, nowMs]);

  // P1.2: Start from the COMPLETE subscription inventory so ZERO subscriptions can ever disappear!
  // Attach snapshots, linked upstream accounts, and matching management credentials.
  const allSeatRows = useMemo<FleetSeatRow[]>(() => {
    const rowsByKey = new Map<string, FleetSeatRow>();

    // Map management credentials -> resolved identity for per-seat refresh matching
    const credByAcctId = new Map<string, string[]>();
    const credBySubId = new Map<string, string[]>();
    const unassignedCreds: Array<{
      file: ManagementCredentialFile;
      providerId: string;
      key: string;
      label: string;
    }> = [];

    for (const file of mgmtCredentials) {
      if (file.disabled === true) continue;
      const prov = detectQuotaProvider(file);
      if (!prov) continue;
      const ident = resolveCredentialIdentity(
        file,
        prov,
        hasAnalytics ? liveUpstreamAccounts : [],
        activeProxyInstanceId
      );
      if (ident.upstreamAccountId) {
        const list = credByAcctId.get(ident.upstreamAccountId) ?? [];
        list.push(file.name);
        credByAcctId.set(ident.upstreamAccountId, list);
      }
      if (ident.subscriptionId) {
        const list = credBySubId.get(ident.subscriptionId) ?? [];
        list.push(file.name);
        credBySubId.set(ident.subscriptionId, list);
      } else if (!ident.upstreamAccountId) {
        unassignedCreds.push({
          file,
          providerId: prov,
          key: ident.credentialKey,
          label: ident.accountLabel,
        });
      }
    }

    // 1. Seed EVERY subscription from inventory (all 14 subscriptions always visible!)
    if (dataMode === 'synthetic') {
      for (const s of syntheticSubscriptions) {
        rowsByKey.set(s.id, {
          key: s.id,
          isSubscription: true,
          subscriptionId: s.id,
          upstreamAccountIds: [`acct-${s.id}`],
          title: s.name,
          providerId: s.providerId.toLowerCase(),
          planType: s.planName,
          accountLabel: s.name,
          snapshots: [],
          planWindows: [],
          fiveHourLeft: null,
          sevenDayLeft: null,
          monthlyLeft: null,
          mostConstrained: null,
          minRemainingPct: null,
          nearestResetMs: null,
          lastObservedAtMs: null,
          fleetStatus: 'unknown',
          statusLabel: 'Awaiting refresh',
          matchingCredNames: [],
        });
      }
    } else if (hasAnalytics) {
      const acctsBySub = new Map<string, typeof liveUpstreamAccounts>();
      for (const a of liveUpstreamAccounts) {
        if (a.active_subscription_id) {
          const list = acctsBySub.get(a.active_subscription_id) ?? [];
          list.push(a);
          acctsBySub.set(a.active_subscription_id, list);
        }
      }
      for (const sub of liveSubscriptions) {
        const linkedAccts = acctsBySub.get(sub.id) ?? [];
        const credNames = Array.from(
          new Set([
            ...(credBySubId.get(sub.id) ?? []),
            ...linkedAccts.flatMap((a) => credByAcctId.get(a.id) ?? []),
          ])
        );
        rowsByKey.set(sub.id, {
          key: sub.id,
          isSubscription: true,
          subscriptionId: sub.id,
          upstreamAccountIds: linkedAccts.map((a) => a.id),
          title: sub.name,
          providerId: sub.provider_id.toLowerCase(),
          planType: sub.plan_name || '',
          accountLabel:
            linkedAccts.map((a) => a.account_label).filter(Boolean).join(', ') || 'No linked account yet',
          snapshots: [],
          planWindows: [],
          fiveHourLeft: null,
          sevenDayLeft: null,
          monthlyLeft: null,
          mostConstrained: null,
          minRemainingPct: null,
          nearestResetMs: null,
          lastObservedAtMs: null,
          fleetStatus: 'unknown',
          statusLabel: 'Awaiting refresh',
          matchingCredNames: credNames,
        });
      }
    }

    // 2. Attach all merged snapshots to their subscription (or create an unassigned account row)
    for (const q of mergedSnapshots) {
      const rowKey =
        (q.subscription_id && rowsByKey.has(q.subscription_id) ? q.subscription_id : '') ||
        q.subscription_id ||
        q.upstream_account_id ||
        `${q.provider_id || 'unknown'}:${q.auth_id || q.auth_index || q.account_label || 'seat'}`;

      let row = rowsByKey.get(rowKey);
      if (!row) {
        row = {
          key: rowKey,
          isSubscription: Boolean(q.subscription_id),
          subscriptionId: q.subscription_id || '',
          upstreamAccountIds: q.upstream_account_id ? [q.upstream_account_id] : [],
          title: q.subscription_name || q.account_label || q.upstream_account_id || rowKey,
          providerId: (q.provider_id || 'unknown').toLowerCase(),
          planType: q.plan_type || '',
          accountLabel: q.account_label || q.upstream_account_id || rowKey,
          snapshots: [],
          planWindows: [],
          fiveHourLeft: null,
          sevenDayLeft: null,
          monthlyLeft: null,
          mostConstrained: null,
          minRemainingPct: null,
          nearestResetMs: null,
          lastObservedAtMs: null,
          fleetStatus: 'unknown',
          statusLabel: 'Awaiting refresh',
          matchingCredNames: q.upstream_account_id ? (credByAcctId.get(q.upstream_account_id) ?? []) : [],
        };
        rowsByKey.set(rowKey, row);
      }
      row.snapshots.push(q);
      if (!row.planType && q.plan_type) row.planType = q.plan_type;
      if (q.upstream_account_id && !row.upstreamAccountIds.includes(q.upstream_account_id)) {
        row.upstreamAccountIds.push(q.upstream_account_id);
      }
    }

    // 3. Attach refresh results (including errors / empty responses / newly discovered idle credentials)
    for (const r of Object.values(refreshResults)) {
      const rowKey =
        (r.subscriptionId && rowsByKey.has(r.subscriptionId) ? r.subscriptionId : '') ||
        r.upstreamAccountId ||
        r.credentialKey;
      let row = rowsByKey.get(rowKey);
      if (!row) {
        row = {
          key: rowKey,
          isSubscription: Boolean(r.subscriptionId),
          subscriptionId: r.subscriptionId,
          upstreamAccountIds: r.upstreamAccountId ? [r.upstreamAccountId] : [],
          title: r.accountLabel || r.credentialName,
          providerId: r.providerId,
          planType: r.planType ?? '',
          accountLabel: r.accountLabel || r.credentialName,
          snapshots: r.snapshots,
          planWindows: [],
          fiveHourLeft: null,
          sevenDayLeft: null,
          monthlyLeft: null,
          mostConstrained: null,
          minRemainingPct: null,
          nearestResetMs: null,
          lastObservedAtMs: null,
          fleetStatus: 'unknown',
          statusLabel: 'Awaiting refresh',
          matchingCredNames: [r.credentialName],
        };
        rowsByKey.set(rowKey, row);
      }
      row.refreshResult = r;
      if (!row.matchingCredNames.includes(r.credentialName)) {
        row.matchingCredNames.push(r.credentialName);
      }
    }

    // 4. In Management-only mode (no subscription inventory), seed discovered credentials so they are visible before Refresh
    if (!hasAnalytics && dataMode === 'live') {
      for (const uc of unassignedCreds) {
        if (!rowsByKey.has(uc.key)) {
          rowsByKey.set(uc.key, {
            key: uc.key,
            isSubscription: false,
            subscriptionId: '',
            upstreamAccountIds: [],
            title: uc.label,
            providerId: uc.providerId,
            planType: '',
            accountLabel: uc.file.name,
            snapshots: [],
            planWindows: [],
            fiveHourLeft: null,
            sevenDayLeft: null,
            monthlyLeft: null,
            mostConstrained: null,
            minRemainingPct: null,
            nearestResetMs: null,
            lastObservedAtMs: null,
            fleetStatus: 'unknown',
            statusLabel: 'Awaiting refresh',
            matchingCredNames: [uc.file.name],
          });
        }
      }
    }

    // 5. Compute per-window normalized metrics & fleet status for every row
    const computed: FleetSeatRow[] = [];
    for (const row of rowsByKey.values()) {
      const normalized = sortNormalizedWindows(
        row.snapshots.map((s) => normalizeQuotaWindow(s, nowMs))
      );
      const planWindows = normalized.filter((w) => !w.isGenericRateLimit);
      const pickPrimary = (kind: string) =>
        planWindows.find((w) => w.snapshot.window_kind === kind && !w.modelScopeLabel) ??
        planWindows.find((w) => w.snapshot.window_kind === kind) ??
        null;

      const fiveHourLeft = pickPrimary('rolling_5h');
      const sevenDayLeft = pickPrimary('rolling_7d');
      const monthlyLeft = pickPrimary('rolling_monthly');

      const validActive = planWindows.filter(
        (w) => !w.isExpired && w.remainingPct !== null
      );
      const mostConstrained =
        [...validActive].sort((a, b) => {
          if (a.isRejected !== b.isRejected) return a.isRejected ? -1 : 1;
          return (a.remainingPct ?? 101) - (b.remainingPct ?? 101);
        })[0] ?? null;

      const minRemainingPct = mostConstrained?.remainingPct ?? null;
      const futureResets = planWindows
        .map((w) => w.snapshot.resets_at_ms)
        .filter((r): r is number => r != null && r > nowMs);
      const nearestResetMs = futureResets.length > 0 ? Math.min(...futureResets) : null;
      const obsTimes = row.snapshots.map((s) => s.observed_at_ms).filter((t) => t > 0);
      const lastObservedAtMs = obsTimes.length > 0 ? Math.max(...obsTimes) : null;

      const statusObj = deriveSeatFleetStatus(planWindows, fiveHourLeft, sevenDayLeft, monthlyLeft);
      computed.push({
        ...row,
        planWindows,
        fiveHourLeft,
        sevenDayLeft,
        monthlyLeft,
        mostConstrained,
        minRemainingPct,
        nearestResetMs,
        lastObservedAtMs,
        fleetStatus: statusObj.status,
        statusLabel: statusObj.label,
      });
    }

    return computed;
  }, [
    dataMode,
    hasAnalytics,
    syntheticSubscriptions,
    liveSubscriptions,
    liveUpstreamAccounts,
    mergedSnapshots,
    refreshResults,
    mgmtCredentials,
    activeProxyInstanceId,
    nowMs,
  ]);

  // Fleet Provider Summary Table (counts by seat status, NEVER averaging percentages across seats!)
  const fleetSummaryRows = useMemo(() => {
    const primarySeats = allSeatRows.filter((r) => r.isSubscription || !hasAnalytics);
    const byProvider = new Map<
      string,
      {
        provider: string;
        seats: number;
        available: number;
        constrained: number;
        exhausted: number;
        stale: number;
        unknown: number;
      }
    >();
    for (const r of primarySeats) {
      const p = r.providerId || 'unknown';
      const cur = byProvider.get(p) ?? {
        provider: p,
        seats: 0,
        available: 0,
        constrained: 0,
        exhausted: 0,
        stale: 0,
        unknown: 0,
      };
      cur.seats++;
      cur[r.fleetStatus]++;
      byProvider.set(p, cur);
    }
    const list = Array.from(byProvider.values()).sort((a, b) => b.seats - a.seats || a.provider.localeCompare(b.provider));
    if (list.length > 0) {
      list.push({
        provider: 'Total',
        seats: list.reduce((a, b) => a + b.seats, 0),
        available: list.reduce((a, b) => a + b.available, 0),
        constrained: list.reduce((a, b) => a + b.constrained, 0),
        exhausted: list.reduce((a, b) => a + b.exhausted, 0),
        stale: list.reduce((a, b) => a + b.stale, 0),
        unknown: list.reduce((a, b) => a + b.unknown, 0),
      });
    }
    return list;
  }, [allSeatRows, hasAnalytics]);

  const filteredSeatRows = useMemo(() => {
    const filtered = allSeatRows.filter((r) => {
      if (providerFilter !== 'all' && r.providerId !== providerFilter) return false;
      if (statusFilter !== 'all' && r.fleetStatus !== statusFilter) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (sortMode === 'name_asc') return a.title.localeCompare(b.title);
      if (sortMode === 'reset_asc') {
        const ra = a.nearestResetMs ?? Number.MAX_SAFE_INTEGER;
        const rb = b.nearestResetMs ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return a.title.localeCompare(b.title);
      }
      // Default: exhausted/lowest remaining quota first, unknown last
      const aScore = a.fleetStatus === 'exhausted' ? -1 : a.minRemainingPct ?? 999;
      const bScore = b.fleetStatus === 'exhausted' ? -1 : b.minRemainingPct ?? 999;
      if (aScore !== bScore) return aScore - bScore;
      return a.title.localeCompare(b.title);
    });
  }, [allSeatRows, providerFilter, statusFilter, sortMode]);

  const providerOptions = useMemo(() => {
    const provs = Array.from(new Set(allSeatRows.map((r) => r.providerId))).sort();
    return [{ value: 'all', content: 'All providers' }, ...provs.map((p) => ({ value: p, content: p }))];
  }, [allSeatRows]);

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Remaining Quotas by Seat, Window &amp; Model</Text>
          <Text variant="body-1" color="secondary">
            Complete subscription inventory · Per-window remaining capacity (5h, 7d, monthly, and model pools) · Read-only provider refresh
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {dataMode === 'live' && hasAnalytics && (
            <Button
              view="outlined"
              size="s"
              loading={backfilling}
              onClick={() => void handleBackfillFromHeaders()}
            >
              Backfill Stored Headers
            </Button>
          )}
          {dataMode === 'live' && hasManagement && (
            <Button
              view="action"
              size="s"
              loading={refreshingAll}
              disabled={!mgmtCaps && accessMode !== 'management_only'}
              onClick={() => void executeLiveRefresh()}
              data-testid="quota-refresh-live-btn"
            >
              <Icon data={ArrowsRotateLeft} size={14} />
              Refresh All Seats
            </Button>
          )}
        </Flex>
      </Flex>

      {accessMode === 'analytics_only' && (
        <Alert
          theme="info"
          title="Analytics-only mode — displaying stored quota observations"
          message="Live provider refresh for idle seats, Codex, and Antigravity requires Proxy Management access. Configure a management key in Settings to enable on-demand refresh."
        />
      )}

      {accessMode === 'management_only' && (
        <Alert
          theme="info"
          title="Management-only mode — direct read-only provider refresh"
          message="Refresh queries Claude, Codex, and Antigravity directly via CLIProxyAPI without writing to Analytics."
        />
      )}

      {loadError && <Alert theme="danger" title="Quota warning / error" message={loadError} />}
      {notice && <Alert theme="success" title={notice} />}

      {/* Fleet Quota Overview Summary Table (by Provider — seat counts only, no misleading averaged %) */}
      {fleetSummaryRows.length > 0 && (
        <div className="cpa-panel" data-testid="fleet-quota-summary-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">Fleet Quota Overview</Text>
              <Text variant="caption-2" color="secondary">
                Seat counts by provider and live quota health · Percentages are never averaged across plans with different allowances
              </Text>
            </Flex>
            <Label size="xs" theme="success" icon={<Icon data={ShieldCheck} size={12} />}>
              READ-ONLY QUOTA
            </Label>
          </Flex>
          <ConsoleTable
            data={fleetSummaryRows}
            emptyMessage="No subscriptions registered."
            columns={[
              {
                id: 'provider',
                name: 'Provider',
                cell: (r) => (
                  <Text variant={r.provider === 'Total' ? 'subheader-1' : 'body-1'}>
                    {r.provider}
                  </Text>
                ),
              },
              { id: 'seats', name: 'Seats', cell: (r) => <span className="cpa-mono">{r.seats}</span> },
              {
                id: 'available',
                name: 'Available',
                cell: (r) => <Label size="xs" theme={r.available > 0 ? 'success' : 'normal'}>{r.available}</Label>,
              },
              {
                id: 'constrained',
                name: 'Constrained',
                cell: (r) => <Label size="xs" theme={r.constrained > 0 ? 'warning' : 'normal'}>{r.constrained}</Label>,
              },
              {
                id: 'exhausted',
                name: 'Exhausted',
                cell: (r) => <Label size="xs" theme={r.exhausted > 0 ? 'danger' : 'normal'}>{r.exhausted}</Label>,
              },
              {
                id: 'stale',
                name: 'Stale',
                cell: (r) => <Label size="xs" theme={r.stale > 0 ? 'warning' : 'normal'}>{r.stale}</Label>,
              },
              {
                id: 'unknown',
                name: 'Unknown',
                cell: (r) => <Label size="xs" theme="normal">{r.unknown}</Label>,
              },
            ]}
          />
        </div>
      )}

      {/* Consolidated Seat Table (ALL subscriptions always shown + filters & sorting) */}
      <div className="cpa-panel" data-testid="fleet-quota-seats-table">
        <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
          <Text variant="subheader-2">
            Subscription &amp; Account Quotas ({filteredSeatRows.length} of {allSeatRows.length})
          </Text>
          <Flex alignItems="center" gap="spacing-2" wrap="wrap">
            <Select
              size="s"
              value={[providerFilter]}
              onUpdate={(v) => setProviderFilter(v[0] ?? 'all')}
              options={providerOptions}
            />
            <Select
              size="s"
              value={[statusFilter]}
              onUpdate={(v) => setStatusFilter(v[0] ?? 'all')}
              options={[
                { value: 'all', content: 'All statuses' },
                { value: 'exhausted', content: 'Exhausted' },
                { value: 'constrained', content: 'Constrained' },
                { value: 'available', content: 'Available' },
                { value: 'stale', content: 'Stale / Expired' },
                { value: 'unknown', content: 'Unknown / Awaiting' },
              ]}
            />
            <Select
              size="s"
              value={[sortMode]}
              onUpdate={(v) => setSortMode((v[0] ?? 'remaining_asc') as QuotaSortMode)}
              options={[
                { value: 'remaining_asc', content: 'Sort: Lowest remaining' },
                { value: 'reset_asc', content: 'Sort: Nearest reset' },
                { value: 'name_asc', content: 'Sort: Name A–Z' },
              ]}
            />
          </Flex>
        </Flex>

        {loadingStored && allSeatRows.length === 0 ? (
          <StateNotice kind="loading" title="Loading quota snapshots..." description="Reading latest per-seat window observations." />
        ) : (
          <ConsoleTable
            data={filteredSeatRows}
            emptyMessage="No subscriptions or credentials match the active filter."
            columns={[
              {
                id: 'seat',
                name: 'Subscription / Seat',
                cell: (r) => (
                  <Flex direction="column">
                    <Flex alignItems="center" gap="spacing-1">
                      <Text variant="body-1">{r.title}</Text>
                      <Label size="xs" theme="info">{r.providerId}</Label>
                      {!r.isSubscription && <Label size="xs" theme="normal">Unassigned</Label>}
                    </Flex>
                    <Text variant="caption-2" color="secondary" className="cpa-mono">
                      {r.planType ? `${r.planType} · ` : ''}{r.accountLabel}
                    </Text>
                  </Flex>
                ),
              },
              { id: 'w5h', name: '5h left', cell: (r) => formatCellWindow(r.fiveHourLeft) },
              { id: 'w7d', name: '7d left', cell: (r) => formatCellWindow(r.sevenDayLeft) },
              { id: 'wmo', name: 'Monthly left', cell: (r) => formatCellWindow(r.monthlyLeft) },
              {
                id: 'constrained',
                name: 'Most Constrained / Model',
                cell: (r) =>
                  r.mostConstrained ? (
                    <Text variant="caption-2" className="cpa-mono">
                      {r.mostConstrained.shortLabel}
                      {r.mostConstrained.modelScopeLabel ? ` · ${r.mostConstrained.modelScopeLabel}` : ''}
                      {r.mostConstrained.remainingPct != null ? ` (${Math.round(r.mostConstrained.remainingPct)}%)` : ''}
                    </Text>
                  ) : (
                    <Text variant="caption-2" color="secondary">—</Text>
                  ),
              },
              {
                id: 'reset',
                name: 'Next Reset',
                cell: (r) =>
                  r.nearestResetMs ? (
                    <Text variant="caption-2" className="cpa-mono">
                      {formatCountdown(r.nearestResetMs, nowMs)} ({formatLocalResetTime(r.nearestResetMs, nowMs)})
                    </Text>
                  ) : (
                    <Text variant="caption-2" color="secondary">—</Text>
                  ),
              },
              {
                id: 'obs',
                name: 'Last Refresh',
                cell: (r) =>
                  r.lastObservedAtMs ? (
                    <Text variant="caption-2" color="secondary">
                      {formatObservationAge(Math.max(0, nowMs - r.lastObservedAtMs))}
                    </Text>
                  ) : (
                    <Text variant="caption-2" color="secondary">Never</Text>
                  ),
              },
              {
                id: 'status',
                name: 'Status',
                cell: (r) => (
                  <Label
                    size="xs"
                    theme={
                      r.fleetStatus === 'exhausted'
                        ? 'danger'
                        : r.fleetStatus === 'constrained' || r.fleetStatus === 'stale'
                        ? 'warning'
                        : r.fleetStatus === 'available'
                        ? 'success'
                        : 'normal'
                    }
                  >
                    {r.statusLabel}
                  </Label>
                ),
              },
              {
                id: 'actions',
                name: 'Actions',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-1">
                    {dataMode === 'live' && hasManagement && r.matchingCredNames.length > 0 && (
                      <Button
                        view="outlined"
                        size="xs"
                        loading={refreshingSeatKey === r.key}
                        onClick={() => void executeLiveRefresh(r.matchingCredNames, r.key)}
                        data-testid={`refresh-seat-btn-${r.key}`}
                      >
                        Refresh
                      </Button>
                    )}
                    {r.subscriptionId && hasAnalytics && (
                      <Button
                        view="flat"
                        size="xs"
                        onClick={() => openSubscription(r.subscriptionId)}
                      >
                        Expenditure
                      </Button>
                    )}
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </div>

      {/* Detailed Per-Window Breakdown Cards */}
      {filteredSeatRows.length > 0 && (
        <div className="cpa-grid-2">
          {filteredSeatRows.map((seat) => (
            <div key={seat.key} className="cpa-panel" data-testid={`quota-seat-card-${seat.key}`}>
              <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-2">
                <Flex direction="column" gap="spacing-half">
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    <Text variant="subheader-2">{seat.title}</Text>
                    <Label size="xs" theme="info">{seat.providerId}</Label>
                    {seat.planType && <Label size="xs" theme="normal">{seat.planType}</Label>}
                  </Flex>
                  <Text variant="caption-2" color="secondary" className="cpa-mono">
                    {seat.accountLabel}
                  </Text>
                </Flex>
                <Flex alignItems="center" gap="spacing-1">
                  {dataMode === 'live' && hasManagement && seat.matchingCredNames.length > 0 && (
                    <Button
                      view="outlined"
                      size="xs"
                      loading={refreshingSeatKey === seat.key}
                      onClick={() => void executeLiveRefresh(seat.matchingCredNames, seat.key)}
                    >
                      <Icon data={ArrowsRotateLeft} size={12} />
                      Refresh
                    </Button>
                  )}
                  {seat.subscriptionId && hasAnalytics && (
                    <Button view="flat" size="xs" onClick={() => openSubscription(seat.subscriptionId)}>
                      Seat Detail
                    </Button>
                  )}
                </Flex>
              </Flex>

              {seat.refreshResult?.outcome === 'error' && (
                <Alert
                  theme="warning"
                  title="Live refresh failed — preserving last known windows"
                  message={`${seat.refreshResult.error ?? 'Provider error'}${
                    seat.refreshResult.lastGoodObservedAtMs
                      ? ` · Last good reading ${formatObservationAge(
                          Math.max(0, nowMs - seat.refreshResult.lastGoodObservedAtMs)
                        )}`
                      : ''
                  }`}
                />
              )}

              {seat.refreshResult?.outcome === 'empty_response' && (
                <Alert
                  theme="info"
                  title="Provider returned no usable quota windows"
                  message={
                    seat.refreshResult.lastGoodObservedAtMs
                      ? `Preserving last valid windows from ${formatObservationAge(
                          Math.max(0, nowMs - seat.refreshResult.lastGoodObservedAtMs)
                        )}.`
                      : 'Provider returned an empty quota payload.'
                  }
                />
              )}

              <QuotaWindowsPanel
                snapshots={seat.snapshots}
                nowMs={nowMs}
                emptyMessage="Unavailable — awaiting refresh or upstream rate-limit headers for this seat."
              />
            </div>
          ))}
        </div>
      )}
    </Flex>
  );
};
