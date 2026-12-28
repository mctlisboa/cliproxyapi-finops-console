import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Flex, Icon, Label, Select, Text } from '@gravity-ui/uikit';
import { ArrowsRotateLeft, ShieldCheck } from '@gravity-ui/icons';
import type { QuotaSnapshotDTO, SubscriptionDTO } from '@cliproxy-finops/analytics-contracts';
import {
  QuotaRefreshCoordinator,
  classifyQuotaCredentials,
  computeCanonicalAccountKey,
  resolveActiveProxyInstance,
  type CredentialQuotaRefreshResult,
  type ManagementCredentialFile,
} from '@cliproxy-finops/api-client';
import { ConsoleTable, StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { QuotaCalendar } from '../components/QuotaCalendar';
import { QuotaWindowsPanel } from '../components/QuotaWindowsPanel';
import { ProviderLogo } from '../components/ProviderLogo';
import {
  formatCountdown,
  formatLocalResetTime,
  formatObservationAge,
  type NormalizedQuotaWindow,
} from '../utils/quotaDisplay';
import {
  buildFleetQuotaModel,
  type FleetSeatRow,
} from '../utils/quotaFleet';
import { extractConfiguredPluginConfigs } from '../utils/routingBoard';

type QuotaSortMode = 'remaining_asc' | 'reset_asc' | 'name_asc';

function formatCellWindow(
  w: NormalizedQuotaWindow | null,
  fallbackKind?: 'not_reported' | 'model_pool_only' | 'never_fetched'
): React.ReactNode {
  if (!w) {
    if (fallbackKind === 'model_pool_only') {
      return <Text variant="caption-2" color="secondary">Model pools</Text>;
    }
    if (fallbackKind === 'never_fetched') {
      return <Text variant="caption-2" color="secondary">Never fetched</Text>;
    }
    return <Text variant="caption-2" color="secondary">Not reported</Text>;
  }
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

function statusTheme(
  status: FleetSeatRow['fleetStatus']
): 'danger' | 'warning' | 'success' | 'normal' {
  switch (status) {
    case 'exhausted':
      return 'danger';
    case 'partially_restricted':
    case 'constrained':
    case 'stale':
      return 'warning';
    case 'available':
      return 'success';
    default:
      return 'normal';
  }
}

export const QuotasScreen: React.FC<{
  view: string;
  onViewChange: (view: string) => void;
}> = ({ view, onViewChange }) => {
  const {
    dataMode,
    accessMode,
    connection,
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

  const bindingStorageKey = `cpa_proxy_instance_binding::${connection.proxyBaseUrl || 'local'}`;

  const coordinatorRef = useRef<QuotaRefreshCoordinator>(new QuotaRefreshCoordinator());
  const [reconcileVersion, setReconcileVersion] = useState(0);

  const [storedQuotas, setStoredQuotas] = useState<QuotaSnapshotDTO[]>([]);
  const [liveRefreshSnapshots, setLiveRefreshSnapshots] = useState<QuotaSnapshotDTO[]>([]);
  const [refreshResults, setRefreshResults] = useState<Record<string, CredentialQuotaRefreshResult>>({});
  const [mgmtCredentials, setMgmtCredentials] = useState<ManagementCredentialFile[]>([]);
  const [mgmtPluginInstanceId, setMgmtPluginInstanceId] = useState<string>('');
  const [mgmtServerId, setMgmtServerId] = useState<string>('');
  const [explicitInstanceId, setExplicitInstanceId] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage.getItem(bindingStorageKey) ?? '';
  });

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

  // Reset all server-scoped quota state whenever server connection changes
  useEffect(() => {
    coordinatorRef.current.clearCache();
    setReconcileVersion((v) => v + 1);
    setStoredQuotas([]);
    setLiveRefreshSnapshots([]);
    setRefreshResults({});
    setMgmtCredentials([]);
    setMgmtPluginInstanceId('');
    setMgmtServerId('');
    setLoadError(null);
    setNotice(null);
    if (typeof window !== 'undefined') {
      setExplicitInstanceId(window.sessionStorage.getItem(bindingStorageKey) ?? '');
    }
  }, [connectionVersion, bindingStorageKey]);

  const handleBindProxyInstance = (nextId: string) => {
    setExplicitInstanceId(nextId);
    if (typeof window !== 'undefined') {
      if (nextId) window.sessionStorage.setItem(bindingStorageKey, nextId);
      else window.sessionStorage.removeItem(bindingStorageKey);
    }
  };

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
      const receivedAt = Date.now();
      // 09.1: Stamp receipt time on each stored snapshot so open-tab aging advances accurately!
      const list = (res.quotas ?? []).map((q) => ({ ...q, received_at_ms: receivedAt }));
      setStoredQuotas(list);
      coordinatorRef.current.seedKnownSnapshots(list);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load stored quota snapshots');
    } finally {
      setLoadingStored(false);
    }
  }, [dataMode, hasAnalytics, analyticsClient]);

  // Q03: Read management credential inventory + authoritative proxy instance metadata
  // directly from the active Management API connection (never guessing from collectors[0]!).
  useEffect(() => {
    if (dataMode !== 'live' || !hasManagement || (!mgmtCaps && accessMode !== 'management_only')) {
      return;
    }
    let cancelled = false;
    Promise.all([
      mgmtAdapter.listCredentials().catch(() => ({ files: [] })),
      mgmtAdapter.getConfig().catch(() => ({})),
      mgmtAdapter.getServerId().catch(() => ({ server_id: '', 'server-id': '' })),
    ]).then(([credsRes, cfgRes, srvRes]) => {
      if (cancelled) return;
      setMgmtCredentials((credsRes.files ?? []) as unknown as ManagementCredentialFile[]);
      const pluginCfgs = extractConfiguredPluginConfigs(cfgRes);
      const obsCfg = pluginCfgs['finops-usage-observer'] ?? {};
      const fromCfg = typeof obsCfg.proxy_instance_id === 'string' ? obsCfg.proxy_instance_id.trim() : '';
      setMgmtPluginInstanceId(fromCfg);
      const sid = String(srvRes['server-id'] ?? srvRes.server_id ?? '').trim();
      setMgmtServerId(sid);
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

  // Q03: Explicit, heartbeat-order-independent proxy instance resolution
  const instanceResolution = useMemo(
    () =>
      resolveActiveProxyInstance({
        explicitInstanceId,
        managementPluginInstanceId: mgmtPluginInstanceId,
        managementServerId: mgmtServerId,
        collectorInstanceIds: (liveHealth?.collectors ?? []).map((c) => c.proxy_instance_id),
        accountInstanceIds: liveUpstreamAccounts.map((a) => a.proxy_instance_id),
      }),
    [explicitInstanceId, mgmtPluginInstanceId, mgmtServerId, liveHealth, liveUpstreamAccounts]
  );

  const activeProxyInstanceId = instanceResolution.instanceId;
  const instanceBlocked = hasAnalytics && instanceResolution.status !== 'resolved';
  const showProxyBindingControl =
    dataMode === 'live' &&
    hasAnalytics &&
    (instanceResolution.candidates.length > 1 ||
      Boolean(explicitInstanceId) ||
      instanceResolution.status !== 'resolved');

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
        hasAnalytics && !instanceBlocked ? liveUpstreamAccounts : [],
        {
          proxyInstanceId: activeProxyInstanceId,
          force: true,
          concurrency: 3,
        }
      );

      // Pair every fresh snapshot with its originating temporary credentialKey so
      // resolved_account_ids from POST /api/v1/quotas/batch reconciles identity immediately (Q01)!
      const freshWithOrigin: Array<{ snap: QuotaSnapshotDTO; tempKey: string }> = [];
      for (const r of results) {
        if (r.status === 'ok' && r.freshSnapshots.length > 0) {
          for (const snap of r.freshSnapshots) {
            freshWithOrigin.push({ snap, tempKey: r.credentialKey });
          }
        }
      }

      let persistedNote = '';
      const reconciledPairs = new Map<string, string>(); // tempKey -> canonical upstream_account_id
      const persistedCanonKeys = new Set<string>();

      if (hasAnalytics && freshWithOrigin.length > 0) {
        if (instanceBlocked) {
          // Q03 + A01: Block persistence writes when instance is ambiguous, stale, or conflicting!
          persistedNote =
            instanceResolution.status === 'binding_conflict' || instanceResolution.status === 'stale_binding'
              ? ' Persistence blocked: clear or update the stale/conflicting proxy instance binding above before persisting snapshots.'
              : ' Persistence blocked: bind this management connection to a specific proxy instance above to persist snapshots.';
        } else {
          const batchRes = await analyticsClient.recordQuotaSnapshotsBatch(
            freshWithOrigin.map((x) => x.snap)
          );
          const resolvedIds = batchRes.resolved_account_ids ?? [];
          for (let i = 0; i < freshWithOrigin.length; i++) {
            const canonId = resolvedIds[i];
            if (canonId) {
              reconciledPairs.set(freshWithOrigin[i].tempKey, canonId);
              persistedCanonKeys.add(`acct:${canonId}`);
              coordinatorRef.current.reconcileAccountId(freshWithOrigin[i].tempKey, canonId);
            }
          }
          if (reconciledPairs.size > 0) {
            setReconcileVersion((v) => v + 1);
          }

          if (batchRes.failed && batchRes.failed > 0) {
            const firstErr = batchRes.errors?.[0]?.error ?? 'validation error';
            setLoadError(
              `Persisted ${batchRes.recorded} snapshot(s), but ${batchRes.failed} failed (${firstErr}).`
            );
          } else {
            persistedNote = ` Persisted ${batchRes.recorded} sanitized snapshot(s) to Analytics.`;
          }
        }
      } else if (!hasAnalytics) {
        persistedNote =
          ' Displayed directly from Proxy Management (zero Analytics writes in Management-only mode).';
      }

      // Reconcile refreshResults & liveRefreshSnapshots using the canonical account key (Q01)
      const reconciledMap = coordinatorRef.current.getReconciledMap();

      setRefreshResults((prev) => {
        const next: Record<string, CredentialQuotaRefreshResult> = {};
        for (const [k, v] of Object.entries(prev)) {
          const mapped = reconciledMap.get(k);
          const canonId = mapped?.startsWith('acct:') ? mapped.slice(5) : v.upstreamAccountId;
          const nextKey = mapped ?? k;
          next[nextKey] = canonId ? { ...v, upstreamAccountId: canonId } : v;
        }
        for (const r of results) {
          const canonId = reconciledPairs.get(r.credentialKey) ?? r.upstreamAccountId;
          const key = canonId ? `acct:${canonId}` : r.credentialKey;
          next[key] = {
            ...r,
            upstreamAccountId: canonId || '',
            snapshots: r.snapshots.map((s) =>
              canonId ? { ...s, upstream_account_id: canonId } : s
            ),
          };
        }
        return next;
      });

      if (hasAnalytics && !instanceBlocked && freshWithOrigin.length > 0) {
        // Reload authoritative stored quotas + upstream accounts from Analytics and clear
        // superseded temporary liveRefreshSnapshots so stored server attribution is authoritative (Q01 + A02)!
        await Promise.all([loadStoredQuotas(), refreshLive()]);
        setLiveRefreshSnapshots((prev) =>
          prev
            .map((s) => {
              const tempK = computeCanonicalAccountKey({
                upstreamAccountId: s.upstream_account_id,
                proxyInstanceId: s.proxy_instance_id || activeProxyInstanceId,
                providerId: s.provider_id,
                authId: s.auth_id,
                authIndex: s.auth_index,
                accountId: s.account_id,
                reconciledMap,
              });
              const resolved = reconciledPairs.get(tempK);
              return resolved ? { ...s, upstream_account_id: resolved } : s;
            })
            .filter((s) => {
              if (!s.upstream_account_id) return false;
              return !persistedCanonKeys.has(`acct:${s.upstream_account_id}`);
            })
        );
      } else {
        // Management-only or ambiguous read-only preview: store merged snapshots under ONE canonical key
        const displayUpdates = results.flatMap((r) => r.snapshots);
        setLiveRefreshSnapshots((prev) => {
          const map = new Map<string, QuotaSnapshotDTO>();
          const keyOf = (s: QuotaSnapshotDTO) => {
            const ak = computeCanonicalAccountKey({
              upstreamAccountId: s.upstream_account_id,
              proxyInstanceId: s.proxy_instance_id || activeProxyInstanceId,
              providerId: s.provider_id,
              authId: s.auth_id,
              authIndex: s.auth_index,
              accountId: s.account_id,
              reconciledMap,
            });
            return `${ak}|${s.window_kind}|${s.unit_label || 'percent'}|${s.model_scope || '*'}`;
          };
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
      }

      const okCount = results.filter((r) => r.status === 'ok').length;
      const emptyCount = results.filter((r) => r.outcome === 'empty_response').length;
      const errCount = results.filter((r) => r.status === 'error').length;
      const classified = classifyQuotaCredentials(selectedFiles);
      const skippedCount = classified.skipped.length;
      setNotice(
        `Refreshed ${results.length} eligible credential(s): ${okCount} ok${emptyCount > 0 ? ` (${emptyCount} empty)` : ''}, ${errCount} failed${skippedCount > 0 ? `, ${skippedCount} skipped (unsupported/disabled)` : ''}.${persistedNote}`
      );
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Live provider quota refresh failed');
    } finally {
      setRefreshingAll(false);
      setRefreshingSeatKey(null);
    }
  };

  // Synthetic data conversion for Demo mode
  const syntheticInputs = useMemo(() => {
    if (dataMode !== 'synthetic') return null;
    const subs: SubscriptionDTO[] = syntheticSubscriptions.map((s) => ({
      id: s.id,
      name: s.name,
      provider_id: s.providerId,
      plan_name: s.planName,
      billing_mode: s.billingMode,
      currency: s.currency ?? 'USD',
      monthly_fee_micros: s.monthlyFeeMicros,
      overage_micros: s.overageMicros,
      billing_frequency: s.billingFrequency,
      billing_anchor_day: s.billingAnchorDay,
      cost_provenance: s.costProvenance,
      allocation_method: s.allocationMethod,
      labels: s.labels,
    }));
    const snaps: QuotaSnapshotDTO[] = [];
    for (const s of syntheticSnapshot.subscriptions) {
      for (const qw of s.subscription.quotaWindows) {
        snaps.push({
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
    return { subs, snaps };
  }, [dataMode, syntheticSubscriptions, syntheticSnapshot, nowMs]);

  const fleetModel = useMemo(
    () =>
      buildFleetQuotaModel({
        hasAnalytics: dataMode === 'synthetic' ? true : hasAnalytics,
        subscriptions: syntheticInputs ? syntheticInputs.subs : liveSubscriptions,
        upstreamAccounts: dataMode === 'synthetic' ? [] : liveUpstreamAccounts,
        storedQuotas: syntheticInputs ? syntheticInputs.snaps : storedQuotas,
        liveRefreshSnapshots: dataMode === 'synthetic' ? [] : liveRefreshSnapshots,
        mgmtCredentials: dataMode === 'synthetic' ? [] : mgmtCredentials,
        refreshResults: dataMode === 'synthetic' ? {} : refreshResults,
        reconciledKeys: coordinatorRef.current.getReconciledMap(),
        activeProxyInstanceId,
        instanceAmbiguous: instanceBlocked,
        nowMs,
      }),
    [
      dataMode,
      hasAnalytics,
      syntheticInputs,
      liveSubscriptions,
      liveUpstreamAccounts,
      storedQuotas,
      liveRefreshSnapshots,
      mgmtCredentials,
      refreshResults,
      reconcileVersion,
      activeProxyInstanceId,
      instanceBlocked,
      nowMs,
    ]
  );

  const filterAndSort = useCallback(
    (rows: readonly FleetSeatRow[]) => {
      const filtered = rows.filter((r) => {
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
        const rankOf = (r: FleetSeatRow) =>
          r.fleetStatus === 'exhausted'
            ? -2
            : r.fleetStatus === 'partially_restricted'
            ? -1
            : r.minRemainingPct ?? 999;
        const diff = rankOf(a) - rankOf(b);
        if (diff !== 0) return diff;
        return a.title.localeCompare(b.title);
      });
    },
    [providerFilter, statusFilter, sortMode]
  );

  const visibleSubscriptions = useMemo(
    () => filterAndSort(fleetModel.subscriptionRows),
    [fleetModel.subscriptionRows, filterAndSort]
  );
  const visibleUnassigned = useMemo(
    () => filterAndSort(fleetModel.unassignedRows),
    [fleetModel.unassignedRows, filterAndSort]
  );

  const allVisibleForCards = useMemo(
    () => [...visibleSubscriptions, ...visibleUnassigned],
    [visibleSubscriptions, visibleUnassigned]
  );

  const providerOptions = useMemo(() => {
    const provs = Array.from(
      new Set([...fleetModel.subscriptionRows, ...fleetModel.unassignedRows].map((r) => r.providerId))
    ).sort();
    return [{ value: 'all', content: 'All providers' }, ...provs.map((p) => ({ value: p, content: p }))];
  }, [fleetModel.subscriptionRows, fleetModel.unassignedRows]);

  const seatTableColumns = useMemo(
    () => [
      {
        id: 'seat',
        name: 'Subscription / Seat',
        cell: (r: FleetSeatRow) => (
          <Flex alignItems="center" gap="spacing-2" style={{ minWidth: 0 }}>
            <ProviderLogo provider={r.providerId} size={20} />
            <Flex direction="column" style={{ minWidth: 0 }}>
              <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                <Text variant="body-1">{r.title}</Text>
                <Label size="xs" theme="info">{r.providerId}</Label>
                {!r.isSubscription && <Label size="xs" theme="normal">Unassigned</Label>}
                {r.proxyInstanceId && instanceResolution.candidates.length > 1 && (
                  <Label size="xs" theme="normal">{r.proxyInstanceId}</Label>
                )}
              </Flex>
              <Text variant="caption-2" color="secondary" className="cpa-mono" ellipsis>
                {r.planType ? `${r.planType} · ` : ''}{r.accountLabel}
              </Text>
            </Flex>
          </Flex>
        ),
      },
      {
        id: 'w5h',
        name: '5h left',
        cell: (r: FleetSeatRow) =>
          formatCellWindow(
            r.fiveHourLeft,
            r.snapshots.length === 0
              ? 'never_fetched'
              : r.snapshots.some((s) => s.model_scope && s.model_scope !== '*')
              ? 'model_pool_only'
              : 'not_reported'
          ),
      },
      {
        id: 'w7d',
        name: '7d left',
        cell: (r: FleetSeatRow) =>
          formatCellWindow(
            r.sevenDayLeft,
            r.snapshots.length === 0
              ? 'never_fetched'
              : r.snapshots.some((s) => s.model_scope && s.model_scope !== '*')
              ? 'model_pool_only'
              : 'not_reported'
          ),
      },
      {
        id: 'wmo',
        name: 'Monthly left',
        cell: (r: FleetSeatRow) =>
          formatCellWindow(
            r.monthlyLeft,
            r.snapshots.length === 0
              ? 'never_fetched'
              : r.snapshots.some((s) => s.model_scope && s.model_scope !== '*')
              ? 'model_pool_only'
              : 'not_reported'
          ),
      },
      {
        id: 'constrained',
        name: 'Affected / Most Constrained Pool',
        cell: (r: FleetSeatRow) =>
          r.exhaustedModelPools.length > 0 ? (
            <Flex gap="spacing-1" wrap="wrap">
              {r.exhaustedModelPools.map((p) => (
                <Label key={p.key} size="xs" theme="danger" className="cpa-mono">
                  {p.modelScopeLabel ?? p.shortLabel}: 0%
                </Label>
              ))}
            </Flex>
          ) : r.mostConstrained ? (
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
        cell: (r: FleetSeatRow) =>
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
        cell: (r: FleetSeatRow) =>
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
        cell: (r: FleetSeatRow) => (
          <Label size="xs" theme={statusTheme(r.fleetStatus)}>
            {r.statusLabel}
          </Label>
        ),
      },
      {
        id: 'actions',
        name: 'Actions',
        cell: (r: FleetSeatRow) => (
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
              <Button view="flat" size="xs" onClick={() => openSubscription(r.subscriptionId)}>
                Expenditure
              </Button>
            )}
          </Flex>
        ),
      },
    ],
    [
      dataMode,
      hasManagement,
      hasAnalytics,
      refreshingSeatKey,
      nowMs,
      openSubscription,
      instanceResolution.candidates.length,
    ]
  );

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Remaining Quotas by Seat, Window &amp; Model</Text>
          <Text variant="body-1" color="secondary">
            Complete subscription inventory · General vs model-specific windows · Read-only provider refresh
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          {showProxyBindingControl && (
            <Select
              size="s"
              label="Proxy instance"
              value={[explicitInstanceId || (instanceResolution.status === 'resolved' ? instanceResolution.instanceId : '')]}
              onUpdate={(v) => handleBindProxyInstance(v[0] ?? '')}
              options={[
                { value: '', content: 'Auto-detect (recommended)' },
                ...(explicitInstanceId && !instanceResolution.candidates.includes(explicitInstanceId)
                  ? [{ value: explicitInstanceId, content: `${explicitInstanceId} (obsolete binding)` }]
                  : []),
                ...instanceResolution.candidates.map((id) => ({ value: id, content: id })),
              ]}
            />
          )}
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

      {instanceBlocked && (
        <Alert
          theme="warning"
          title={
            instanceResolution.status === 'binding_conflict'
              ? 'Saved proxy binding conflicts with connected proxy — persistence writes blocked'
              : instanceResolution.status === 'stale_binding'
              ? 'Saved proxy binding is obsolete — persistence writes blocked'
              : 'Multiple proxy instances detected — persistence writes blocked until bound'
          }
          message={
            instanceResolution.reason ??
            'Select or clear the proxy instance binding above to enable quota persistence. Read-only inspection remains available.'
          }
          actions={
            instanceResolution.suggestedInstanceId || explicitInstanceId ? (
              <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                {instanceResolution.suggestedInstanceId && (
                  <Button
                    view="action"
                    size="s"
                    onClick={() => handleBindProxyInstance(instanceResolution.suggestedInstanceId!)}
                    data-testid="use-suggested-proxy-btn"
                  >
                    Use {instanceResolution.suggestedInstanceId}
                  </Button>
                )}
                {explicitInstanceId && (
                  <Button
                    view="outlined"
                    size="s"
                    onClick={() => handleBindProxyInstance('')}
                    data-testid="clear-proxy-binding-btn"
                  >
                    Clear saved binding
                  </Button>
                )}
              </Flex>
            ) : undefined
          }
        />
      )}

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

      <QuotaCalendar
        view={view}
        onViewChange={onViewChange}
        key={connectionVersion}
        rows={hasAnalytics || dataMode === 'synthetic' ? fleetModel.subscriptionRows : fleetModel.unassignedRows}
        credentials={!hasAnalytics && dataMode === 'live'}
        loading={loadingStored || refreshingAll}
        nowMs={nowMs}
      />

      {/* Fleet Quota Overview Summary Table (Paid Subscriptions Only; Never Averaged %) */}
      {fleetModel.providerSummary.length > 0 && (
        <div className="cpa-panel" data-testid="fleet-quota-summary-panel">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">Fleet Quota Overview</Text>
              <Text variant="caption-2" color="secondary">
                {hasAnalytics
                  ? `Paid subscription counts by provider (${fleetModel.subscriptionRows.length} registered; ${fleetModel.unassignedRows.length} unassigned/idle separately below)`
                  : 'Connected credential counts by provider'}
                {' · Percentages are never averaged across seats'}
              </Text>
            </Flex>
            <Flex alignItems="center" gap="spacing-1">
              {activeProxyInstanceId && (
                <Label size="xs" theme="info">Instance: {activeProxyInstanceId}</Label>
              )}
              <Label size="xs" theme="success" icon={<Icon data={ShieldCheck} size={12} />}>
                READ-ONLY QUOTA
              </Label>
            </Flex>
          </Flex>
          <ConsoleTable
            data={fleetModel.providerSummary}
            emptyMessage="No subscriptions registered."
            columns={[
              {
                id: 'provider',
                name: 'Provider',
                cell: (r) => (
                  <Flex alignItems="center" gap="spacing-2">
                    {r.provider !== 'Total' && <ProviderLogo provider={r.provider} size={18} />}
                    <Text variant={r.provider === 'Total' ? 'subheader-1' : 'body-1'}>
                      {r.provider}
                    </Text>
                  </Flex>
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
                id: 'partial',
                name: 'Partially restricted',
                cell: (r) => (
                  <Label size="xs" theme={r.partiallyRestricted > 0 ? 'warning' : 'normal'}>
                    {r.partiallyRestricted}
                  </Label>
                ),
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

      {/* Paid Subscription Inventory Table (ALL registered subscriptions always shown) */}
      {(hasAnalytics || dataMode === 'synthetic') && (
        <div className="cpa-panel" data-testid="fleet-quota-seats-table">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Text variant="subheader-2">
              Paid Subscriptions ({visibleSubscriptions.length} of {fleetModel.subscriptionRows.length})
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
                  { value: 'partially_restricted', content: 'Partially restricted' },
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

          {loadingStored && fleetModel.subscriptionRows.length === 0 ? (
            <StateNotice kind="loading" title="Loading quota snapshots..." description="Reading latest per-seat window observations." />
          ) : (
            <ConsoleTable
              data={visibleSubscriptions}
              emptyMessage="No registered subscriptions match the active filter."
              columns={seatTableColumns}
            />
          )}
        </div>
      )}

      {/* Unassigned / Idle Credentials Table (strictly 1 row per logical credential; separate from paid seats) */}
      {(visibleUnassigned.length > 0 || (!hasAnalytics && dataMode === 'live')) && (
        <div className="cpa-panel" data-testid="unassigned-quota-seats-table">
          <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">
                {hasAnalytics
                  ? `Unassigned & Idle Credentials (${visibleUnassigned.length} of ${fleetModel.unassignedRows.length})`
                  : `Connected Credentials (${visibleUnassigned.length} of ${fleetModel.unassignedRows.length})`}
              </Text>
              <Text variant="caption-2" color="secondary">
                {hasAnalytics
                  ? 'Credentials not yet linked to a paid subscription · Assign in Credentials & Keys to attach to a subscription row'
                  : 'Direct read-only view from CLIProxyAPI credentials'}
              </Text>
            </Flex>
          </Flex>
          <ConsoleTable
            data={visibleUnassigned}
            emptyMessage="No unassigned or idle credentials discovered."
            columns={seatTableColumns}
          />
        </div>
      )}

      {/* Detailed Per-Window Breakdown Cards */}
      {allVisibleForCards.length > 0 && (
        <div className="cpa-grid-2">
          {allVisibleForCards.map((seat) => (
            <div key={seat.key} className="cpa-panel" data-testid={`quota-seat-card-${seat.key}`}>
              <Flex justifyContent="space-between" alignItems="center" wrap="wrap" gap="spacing-2">
                <Flex direction="column" gap="spacing-half" style={{ minWidth: 0 }}>
                  <Flex alignItems="center" gap="spacing-1" wrap="wrap">
                    <ProviderLogo provider={seat.providerId} size={20} />
                    <Text variant="subheader-2">{seat.title}</Text>
                    <Label size="xs" theme="info">{seat.providerId}</Label>
                    {seat.planType && <Label size="xs" theme="normal">{seat.planType}</Label>}
                    <Label size="xs" theme={statusTheme(seat.fleetStatus)}>{seat.statusLabel}</Label>
                  </Flex>
                  <Text variant="caption-2" color="secondary" className="cpa-mono cpa-wrap-anywhere">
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

              {seat.refreshResult?.outcome === 'missing_project_id' && (
                <Alert
                  theme="warning"
                  title="Antigravity project_id missing — raw credential download skipped"
                  message={seat.refreshResult.error ?? 'Supply project_id metadata on this credential to refresh Antigravity quotas without downloading secret credential files.'}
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

      {/* 09.4: Unsupported / Disabled Credentials Separated Clearly from Failed Refreshes */}
      {dataMode === 'live' && hasManagement && (() => {
        const skipped = classifyQuotaCredentials(mgmtCredentials).skipped;
        if (skipped.length === 0) return null;
        return (
          <div className="cpa-panel" data-testid="quota-skipped-credentials-panel">
            <Flex direction="column" gap="spacing-half">
              <Text variant="subheader-2">
                Excluded / Unsupported Quota Credentials ({skipped.length})
              </Text>
              <Text variant="caption-2" color="secondary">
                Listed separately from failed refreshes. Read-only live quota adapters are currently scoped to Claude, Codex, and Antigravity.
              </Text>
            </Flex>
            <ConsoleTable
              data={skipped}
              emptyMessage="No skipped credentials."
              columns={[
                {
                  id: 'name',
                  name: 'Credential',
                  cell: (r) => (
                    <Flex alignItems="center" gap="spacing-2">
                      <ProviderLogo provider={r.providerId} size={18} />
                      <span className="cpa-mono">{r.credentialName}</span>
                    </Flex>
                  ),
                },
                { id: 'prov', name: 'Provider Family', cell: (r) => <Label size="xs" theme="normal">{r.providerId}</Label> },
                {
                  id: 'reason',
                  name: 'Classification',
                  cell: (r) => (
                    <Label size="xs" theme="info">
                      {r.reason === 'disabled' ? 'Disabled' : 'Unsupported family'}
                    </Label>
                  ),
                },
                { id: 'detail', name: 'Detail', accessorKey: 'detail' },
              ]}
            />
          </div>
        );
      })()}
    </Flex>
  );
};
