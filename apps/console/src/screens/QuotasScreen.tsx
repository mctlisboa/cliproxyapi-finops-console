import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Flex, Icon, Label, Select, Text } from '@gravity-ui/uikit';
import { ArrowsRotateLeft, Clock, ShieldCheck, TriangleExclamation } from '@gravity-ui/icons';
import type { QuotaSnapshotDTO } from '@cliproxy-finops/analytics-contracts';
import {
  QuotaRefreshCoordinator,
  type CredentialQuotaRefreshResult,
  type ManagementCredentialFile,
} from '@cliproxy-finops/api-client';
import { StateNotice } from '@cliproxy-finops/ui';
import { useConsole } from '../state/consoleStore';
import { QuotaWindowsPanel } from '../components/QuotaWindowsPanel';
import {
  formatObservationAge,
  normalizeQuotaWindow,
  sortNormalizedWindows,
} from '../utils/quotaDisplay';

interface SeatQuotaGroup {
  key: string;
  title: string;
  providerId: string;
  subscriptionId: string;
  accountLabel: string;
  planType?: string;
  snapshots: QuotaSnapshotDTO[];
  refreshResult?: CredentialQuotaRefreshResult;
}

export const QuotasScreen: React.FC = () => {
  const {
    dataMode,
    accessMode,
    analyticsClient,
    mgmtAdapter,
    mgmtCaps,
    connectionVersion,
    liveSubscriptions,
    liveUpstreamAccounts,
    syntheticSnapshot,
    openSubscription,
  } = useConsole();

  const hasAnalytics = accessMode === 'full' || accessMode === 'analytics_only';
  const hasManagement = accessMode === 'full' || accessMode === 'management_only';

  const coordinatorRef = useRef<QuotaRefreshCoordinator>(new QuotaRefreshCoordinator());

  const [storedQuotas, setStoredQuotas] = useState<QuotaSnapshotDTO[]>([]);
  const [liveRefreshSnapshots, setLiveRefreshSnapshots] = useState<QuotaSnapshotDTO[]>([]);
  const [refreshResults, setRefreshResults] = useState<Record<string, CredentialQuotaRefreshResult>>({});
  const [loadingStored, setLoadingStored] = useState(false);
  const [refreshingLive, setRefreshingLive] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Reset in-memory quota cache whenever server connection changes
  useEffect(() => {
    coordinatorRef.current.clearCache();
    setStoredQuotas([]);
    setLiveRefreshSnapshots([]);
    setRefreshResults({});
    setLoadError(null);
    setNotice(null);
  }, [connectionVersion]);

  // Refresh countdown display every 30s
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
        `Header backfill ${res.quota_backfill.status}: scanned ${res.quota_backfill.scanned_events} events, recorded ${res.quota_backfill.inserted_snapshots} new snapshots.`
      );
      await loadStoredQuotas();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Quota header backfill failed');
    } finally {
      setBackfilling(false);
    }
  };

  const handleRefreshLiveProviders = async () => {
    if (dataMode !== 'live' || !hasManagement) return;
    setRefreshingLive(true);
    setNotice(null);
    setLoadError(null);
    try {
      const credsRes = await mgmtAdapter.listCredentials();
      const files = (credsRes.files ?? []) as unknown as ManagementCredentialFile[];
      const results = await coordinatorRef.current.refreshCredentials(
        mgmtAdapter,
        files,
        hasAnalytics ? liveUpstreamAccounts : [],
        { force: true, concurrency: 3 }
      );

      const nextMap: Record<string, CredentialQuotaRefreshResult> = {};
      const freshToPersist: QuotaSnapshotDTO[] = [];
      const mergedDisplay: QuotaSnapshotDTO[] = [];

      for (const r of results) {
        nextMap[r.upstreamAccountId] = r;
        mergedDisplay.push(...r.snapshots);
        if (r.status === 'ok' && !r.fromCache && r.snapshots.length > 0) {
          freshToPersist.push(...r.snapshots);
        }
      }
      setRefreshResults(nextMap);
      setLiveRefreshSnapshots(mergedDisplay);

      let persistedNote = '';
      if (hasAnalytics && freshToPersist.length > 0) {
        await analyticsClient.recordQuotaSnapshotsBatch(freshToPersist);
        await loadStoredQuotas();
        persistedNote = ` Persisted ${freshToPersist.length} sanitized snapshots to Analytics.`;
      } else if (!hasAnalytics) {
        persistedNote = ' Displayed directly from Proxy Management (no analytics write in Management-only mode).';
      }

      const okCount = results.filter((r) => r.status === 'ok').length;
      const errCount = results.filter((r) => r.status === 'error').length;
      setNotice(
        `Refreshed ${results.length} eligible credential(s): ${okCount} succeeded, ${errCount} failed.${persistedNote}`
      );
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Live provider quota refresh failed');
    } finally {
      setRefreshingLive(false);
    }
  };

  const allSnapshots: QuotaSnapshotDTO[] = useMemo(() => {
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

    // Merge stored + live refreshed snapshots (latest observed_at wins per account/window/unit/scope)
    const byKey = new Map<string, QuotaSnapshotDTO>();
    const consider = (q: QuotaSnapshotDTO) => {
      const key = `${q.upstream_account_id}|${q.window_kind}|${q.unit_label || 'percent'}|${q.model_scope || '*'}`;
      const prev = byKey.get(key);
      if (!prev || q.observed_at_ms >= prev.observed_at_ms) {
        byKey.set(key, q);
      }
    };
    for (const q of storedQuotas) consider(q);
    for (const q of liveRefreshSnapshots) consider(q);
    return Array.from(byKey.values());
  }, [dataMode, syntheticSnapshot, storedQuotas, liveRefreshSnapshots, nowMs]);

  const seatGroups = useMemo<SeatQuotaGroup[]>(() => {
    const subById = new Map(liveSubscriptions.map((s) => [s.id, s]));
    const acctById = new Map(liveUpstreamAccounts.map((a) => [a.id, a]));
    const map = new Map<string, SeatQuotaGroup>();

    for (const q of allSnapshots) {
      const sub = q.subscription_id ? subById.get(q.subscription_id) : undefined;
      const acct = acctById.get(q.upstream_account_id);
      const key = q.subscription_id || q.upstream_account_id;
      let grp = map.get(key);
      if (!grp) {
        const providerId = (q.provider_id || sub?.provider_id || acct?.provider_id || 'unknown').toLowerCase();
        grp = {
          key,
          title: q.subscription_name || sub?.name || q.account_label || acct?.account_label || q.upstream_account_id,
          providerId,
          subscriptionId: q.subscription_id || '',
          accountLabel: q.account_label || acct?.account_label || q.upstream_account_id,
          planType: q.plan_type || sub?.plan_name,
          snapshots: [],
          refreshResult: refreshResults[q.upstream_account_id],
        };
        map.set(key, grp);
      }
      grp.snapshots.push(q);
      if (!grp.planType && q.plan_type) grp.planType = q.plan_type;
      if (!grp.refreshResult && refreshResults[q.upstream_account_id]) {
        grp.refreshResult = refreshResults[q.upstream_account_id];
      }
    }

    // Include failed refresh results even if there were zero prior snapshots
    for (const r of Object.values(refreshResults)) {
      const key = r.subscriptionId || r.upstreamAccountId;
      if (!map.has(key)) {
        map.set(key, {
          key,
          title: r.accountLabel || r.credentialName,
          providerId: r.providerId,
          subscriptionId: r.subscriptionId,
          accountLabel: r.accountLabel,
          planType: r.planType ?? undefined,
          snapshots: r.snapshots,
          refreshResult: r,
        });
      }
    }

    return Array.from(map.values())
      .filter((g) => providerFilter === 'all' || g.providerId === providerFilter)
      .sort((a, b) => {
        const aNorm = sortNormalizedWindows(a.snapshots.map((s) => normalizeQuotaWindow(s, nowMs)));
        const bNorm = sortNormalizedWindows(b.snapshots.map((s) => normalizeQuotaWindow(s, nowMs)));
        const aRej = aNorm.some((w) => w.isRejected) ? 0 : 1;
        const bRej = bNorm.some((w) => w.isRejected) ? 0 : 1;
        if (aRej !== bRej) return aRej - bRej;
        const aMin = Math.min(...aNorm.filter((w) => !w.isExpired && w.remainingPct != null).map((w) => w.remainingPct!), 101);
        const bMin = Math.min(...bNorm.filter((w) => !w.isExpired && w.remainingPct != null).map((w) => w.remainingPct!), 101);
        if (aMin !== bMin) return aMin - bMin;
        return a.title.localeCompare(b.title);
      });
  }, [allSnapshots, liveSubscriptions, liveUpstreamAccounts, refreshResults, providerFilter, nowMs]);

  const providerOptions = useMemo(() => {
    const provs = Array.from(
      new Set(allSnapshots.map((s) => (s.provider_id || 'unknown').toLowerCase()))
    ).sort();
    return [{ value: 'all', content: 'All providers' }, ...provs.map((p) => ({ value: p, content: p }))];
  }, [allSnapshots]);

  const totalPlanWindows = useMemo(
    () => allSnapshots.map((s) => normalizeQuotaWindow(s, nowMs)).filter((w) => !w.isGenericRateLimit),
    [allSnapshots, nowMs]
  );
  const exhaustedCount = totalPlanWindows.filter((w) => w.isRejected).length;
  const staleCount = totalPlanWindows.filter((w) => w.isStale).length;

  return (
    <Flex direction="column" gap="spacing-3">
      <Flex alignItems="center" justifyContent="space-between" wrap="wrap" gap="spacing-2">
        <Flex direction="column" gap="spacing-half">
          <Text variant="header-2">Remaining Quotas by Seat, Window &amp; Model</Text>
          <Text variant="body-1" color="secondary">
            Per-window remaining capacity (5h, 7d, monthly, and model pools) · Read-only provider queries · Never fabricates missing allowances
          </Text>
        </Flex>
        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
          <Select
            size="s"
            value={[providerFilter]}
            onUpdate={(v) => setProviderFilter(v[0] ?? 'all')}
            options={providerOptions}
          />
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
              loading={refreshingLive}
              disabled={!mgmtCaps && accessMode !== 'management_only'}
              onClick={() => void handleRefreshLiveProviders()}
              data-testid="quota-refresh-live-btn"
            >
              <Icon data={ArrowsRotateLeft} size={14} />
              Refresh Idle &amp; Provider Quotas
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
          message="Click 'Refresh Idle & Provider Quotas' to query Claude, Codex, and Antigravity usage directly through CLIProxyAPI without writing to Analytics."
        />
      )}

      {loadError && <Alert theme="danger" title="Quota error" message={loadError} />}
      {notice && <Alert theme="success" title={notice} />}

      <div className="cpa-metric-strip">
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">SEATS WITH QUOTA DATA</Text>
          <Text variant="header-2" className="cpa-num">{seatGroups.length}</Text>
          <Text variant="caption-2" color="secondary">{totalPlanWindows.length} active window observations</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">EXHAUSTED WINDOWS</Text>
          <Text variant="header-2" className="cpa-num" color={exhaustedCount > 0 ? 'danger' : 'positive'}>
            {exhaustedCount}
          </Text>
          <Text variant="caption-2" color="secondary">Per-window status rejected</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">STALE READINGS (&gt;30M)</Text>
          <Text variant="header-2" className="cpa-num" color={staleCount > 0 ? 'warning' : 'secondary'}>
            {staleCount}
          </Text>
          <Text variant="caption-2" color="secondary">Displayed as last known</Text>
        </div>
        <div className="cpa-metric-cell">
          <Text variant="caption-2" color="secondary">SAFETY GUARANTEE</Text>
          <Label size="xs" theme="success" icon={<Icon data={ShieldCheck} size={12} />}>
            READ-ONLY QUOTA
          </Label>
          <Text variant="caption-2" color="secondary">No reset-credit spend or secret export</Text>
        </div>
      </div>

      {loadingStored && seatGroups.length === 0 ? (
        <StateNotice kind="loading" title="Loading stored quota snapshots..." description="Reading latest per-seat window observations." />
      ) : seatGroups.length === 0 ? (
        <StateNotice
          kind="empty"
          title="No quota observations yet"
          description={
            hasManagement
              ? 'Click "Refresh Idle & Provider Quotas" to query Claude, Codex, and Antigravity directly, or backfill from stored response headers.'
              : 'Send traffic through CLIProxyAPI or run header backfill once upstream rate-limit headers are collected.'
          }
          actionLabel={hasManagement ? 'Refresh Idle & Provider Quotas' : undefined}
          onAction={hasManagement ? () => void handleRefreshLiveProviders() : undefined}
        />
      ) : (
        <div className="cpa-grid-2">
          {seatGroups.map((seat) => (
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
                {seat.subscriptionId && hasAnalytics && (
                  <Button
                    view="flat"
                    size="xs"
                    onClick={() => openSubscription(seat.subscriptionId)}
                  >
                    Seat Detail
                  </Button>
                )}
              </Flex>

              {seat.refreshResult?.status === 'error' && (
                <Alert
                  theme="warning"
                  title="Live refresh failed — preserving last known snapshot"
                  message={`${seat.refreshResult.error ?? 'Provider error'}${
                    seat.refreshResult.lastGoodObservedAtMs
                      ? ` · Last good reading ${formatObservationAge(
                          Math.max(0, nowMs - seat.refreshResult.lastGoodObservedAtMs)
                        )}`
                      : ''
                  }`}
                />
              )}

              <QuotaWindowsPanel
                snapshots={seat.snapshots}
                nowMs={nowMs}
                emptyMessage="Unavailable — no provider-reported quota windows returned for this credential."
              />
            </div>
          ))}
        </div>
      )}
    </Flex>
  );
};
