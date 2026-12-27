import type {
  QuotaSnapshotDTO,
  SubscriptionDTO,
  UpstreamAccountDTO,
} from '@cliproxy-finops/analytics-contracts';
import {
  computeCanonicalAccountKey,
  detectQuotaProvider,
  resolveCredentialIdentity,
  type CredentialQuotaRefreshResult,
  type ManagementCredentialFile,
} from '@cliproxy-finops/api-client';
import {
  normalizeQuotaWindow,
  sortNormalizedWindows,
  type NormalizedQuotaWindow,
} from './quotaDisplay.ts';

export type SeatFleetStatus =
  | 'exhausted'
  | 'partially_restricted'
  | 'constrained'
  | 'available'
  | 'stale'
  | 'unknown';

export interface FleetSeatRow {
  key: string;
  isSubscription: boolean;
  subscriptionId: string;
  proxyInstanceId: string;
  upstreamAccountIds: string[];
  title: string;
  providerId: string;
  planType: string;
  accountLabel: string;
  snapshots: QuotaSnapshotDTO[];
  planWindows: NormalizedQuotaWindow[];
  /** General account-wide 5h window ONLY (`model_scope === '*'`). Never substituted with model pools! */
  fiveHourLeft: NormalizedQuotaWindow | null;
  /** General account-wide 7d window ONLY (`model_scope === '*'`). Never substituted with model pools! */
  sevenDayLeft: NormalizedQuotaWindow | null;
  /** General account-wide monthly window ONLY (`model_scope === '*'`). Never substituted with model pools! */
  monthlyLeft: NormalizedQuotaWindow | null;
  /** Exhausted model-specific or code-review pools (shown explicitly when partially restricted). */
  exhaustedModelPools: NormalizedQuotaWindow[];
  mostConstrained: NormalizedQuotaWindow | null;
  minRemainingPct: number | null;
  nearestResetMs: number | null;
  lastObservedAtMs: number | null;
  fleetStatus: SeatFleetStatus;
  statusLabel: string;
  refreshResult?: CredentialQuotaRefreshResult;
  matchingCredNames: string[];
}

export interface FleetProviderSummaryRow {
  provider: string;
  seats: number;
  available: number;
  constrained: number;
  partiallyRestricted: number;
  exhausted: number;
  stale: number;
  unknown: number;
}

export interface FleetQuotaModel {
  /** Paid subscription rows (always contains EVERY registered subscription, never mixed with unassigned credentials). */
  subscriptionRows: FleetSeatRow[];
  /** Standalone unlinked / idle credential rows (strictly 1 row per logical credential; disappears once assigned to a subscription). */
  unassignedRows: FleetSeatRow[];
  /** Provider-level fleet summary over paid subscriptions (or credentials in management-only mode). */
  providerSummary: FleetProviderSummaryRow[];
}

/**
 * Classifies a seat's quota health separating account-wide general windows from
 * model-specific and code-review pools (Q02).
 *
 * Rules:
 *   - Only an active (fresh, non-expired) GENERAL window (`model_scope === '*'`) at 0% / rejected
 *     marks the entire seat `exhausted`.
 *   - An active model-specific or code-review pool at 0% / rejected marks the seat
 *     `partially_restricted` (even when general allowance is available or unknown!),
 *     preserving visibility of remaining general capacity and naming the affected pool.
 *   - Expired or stale (>30m) model-specific exhaustion NEVER triggers `exhausted` or
 *     `partially_restricted`.
 */
export function classifySeatQuotaStatus(
  planWindows: readonly NormalizedQuotaWindow[]
): {
  status: SeatFleetStatus;
  label: string;
  fiveHourLeft: NormalizedQuotaWindow | null;
  sevenDayLeft: NormalizedQuotaWindow | null;
  monthlyLeft: NormalizedQuotaWindow | null;
  exhaustedModelPools: NormalizedQuotaWindow[];
} {
  // General columns strictly use account-wide (`model_scope === '*'`) windows ONLY!
  const generalWindows = planWindows.filter((w) => !w.modelScopeLabel);
  const scopedWindows = planWindows.filter((w) => Boolean(w.modelScopeLabel));

  const fiveHourLeft = generalWindows.find((w) => w.snapshot.window_kind === 'rolling_5h') ?? null;
  const sevenDayLeft = generalWindows.find((w) => w.snapshot.window_kind === 'rolling_7d') ?? null;
  const monthlyLeft = generalWindows.find((w) => w.snapshot.window_kind === 'rolling_monthly') ?? null;

  if (planWindows.length === 0) {
    return {
      status: 'unknown',
      label: 'Awaiting refresh',
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: [],
    };
  }

  const isFreshValid = (w: NormalizedQuotaWindow) =>
    !w.isExpired && !w.isStale && w.remainingPct !== null;

  const activeGeneral = generalWindows.filter(isFreshValid);
  const activeScoped = scopedWindows.filter(isFreshValid);

  if (activeGeneral.length === 0 && activeScoped.length === 0) {
    const anyValid = planWindows.some((w) => w.remainingPct !== null);
    if (!anyValid) {
      return {
        status: 'unknown',
        label: 'Unavailable',
        fiveHourLeft,
        sevenDayLeft,
        monthlyLeft,
        exhaustedModelPools: [],
      };
    }
    const allExpired = planWindows.every((w) => w.isExpired);
    return {
      status: 'stale',
      label: allExpired ? 'Reset elapsed' : 'Stale (>30m)',
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: [],
    };
  }

  const isExhausted = (w: NormalizedQuotaWindow) => w.isRejected || (w.remainingPct ?? 100) <= 0;
  const exhaustedGeneral = activeGeneral.filter(isExhausted);
  const exhaustedScoped = activeScoped.filter(isExhausted);

  if (exhaustedGeneral.length > 0) {
    return {
      status: 'exhausted',
      label: `${exhaustedGeneral[0].shortLabel} exhausted`,
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: exhaustedScoped,
    };
  }

  // Q02: Model-specific or code-review pool exhaustion NEVER marks the whole subscription exhausted!
  if (exhaustedScoped.length > 0) {
    const names = exhaustedScoped.map((w) => w.modelScopeLabel ?? w.shortLabel).join(', ');
    return {
      status: 'partially_restricted',
      label: `Partially restricted (${names})`,
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: exhaustedScoped,
    };
  }

  const constrainedGeneral = activeGeneral.filter((w) => (w.remainingPct ?? 100) <= 25);
  if (constrainedGeneral.length > 0) {
    return {
      status: 'constrained',
      label: `${constrainedGeneral[0].shortLabel} constrained`,
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: [],
    };
  }

  const constrainedScoped = activeScoped.filter((w) => (w.remainingPct ?? 100) <= 25);
  if (constrainedScoped.length > 0) {
    return {
      status: 'constrained',
      label: `${constrainedScoped[0].modelScopeLabel ?? constrainedScoped[0].shortLabel} constrained`,
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: [],
    };
  }

  if (activeGeneral.length === 0 && activeScoped.length > 0) {
    return {
      status: 'available',
      label: 'Model-specific',
      fiveHourLeft,
      sevenDayLeft,
      monthlyLeft,
      exhaustedModelPools: [],
    };
  }

  return {
    status: 'available',
    label: 'Available',
    fiveHourLeft,
    sevenDayLeft,
    monthlyLeft,
    exhaustedModelPools: [],
  };
}

/**
 * Builds the canonical, duplicate-free Fleet Quota Model using ONE unified
 * identity mechanism across stored quotas, live refreshes, management
 * credentials, upstream accounts, and subscriptions (Q01 + Q02 + Q03).
 */
export function buildFleetQuotaModel(params: {
  hasAnalytics: boolean;
  subscriptions: readonly SubscriptionDTO[];
  upstreamAccounts: readonly UpstreamAccountDTO[];
  storedQuotas: readonly QuotaSnapshotDTO[];
  liveRefreshSnapshots: readonly QuotaSnapshotDTO[];
  mgmtCredentials: readonly ManagementCredentialFile[];
  refreshResults: Readonly<Record<string, CredentialQuotaRefreshResult>>;
  reconciledKeys: ReadonlyMap<string, string>;
  activeProxyInstanceId: string;
  instanceAmbiguous?: boolean;
  nowMs?: number;
}): FleetQuotaModel {
  const nowMs = params.nowMs ?? Date.now();
  const acctById = new Map(params.upstreamAccounts.map((a) => [a.id, a]));
  const subById = new Map(params.subscriptions.map((s) => [s.id, s]));

  // Resolve every management credential through the EXACT same canonical identity mechanism.
  const credInfoByCanonKey = new Map<
    string,
    {
      canonicalKey: string;
      upstreamAccountId: string;
      subscriptionId: string;
      providerId: string;
      proxyInstanceId: string;
      label: string;
      credNames: string[];
    }
  >();

  for (const file of params.mgmtCredentials) {
    if (file.disabled === true) continue;
    const prov = detectQuotaProvider(file);
    if (!prov) continue;
    const ident = resolveCredentialIdentity(
      file,
      prov,
      params.hasAnalytics && !params.instanceAmbiguous ? params.upstreamAccounts : [],
      params.activeProxyInstanceId
    );
    const canonicalKey = computeCanonicalAccountKey({
      upstreamAccountId: ident.upstreamAccountId,
      proxyInstanceId: ident.proxyInstanceId,
      providerId: prov,
      authId: ident.authId,
      authIndex: ident.authIndex,
      accountId: ident.accountId,
      fileName: file.name,
      reconciledMap: params.reconciledKeys,
    });
    const resolvedUpstreamId =
      ident.upstreamAccountId ||
      (canonicalKey.startsWith('acct:') ? canonicalKey.slice(5) : '');
    const linkedSub =
      ident.subscriptionId ||
      (resolvedUpstreamId ? acctById.get(resolvedUpstreamId)?.active_subscription_id ?? '' : '');

    const existing = credInfoByCanonKey.get(canonicalKey);
    if (existing) {
      if (!existing.credNames.includes(file.name)) existing.credNames.push(file.name);
    } else {
      credInfoByCanonKey.set(canonicalKey, {
        canonicalKey,
        upstreamAccountId: resolvedUpstreamId,
        subscriptionId: linkedSub,
        providerId: prov,
        proxyInstanceId: ident.proxyInstanceId || params.activeProxyInstanceId,
        label: ident.accountLabel,
        credNames: [file.name],
      });
    }
  }

  // Merge stored + live snapshots strictly by (canonicalAccountKey | window_kind | unit_label | model_scope).
  // A02: Preserve server-side historical attribution verbatim — NEVER fall back from a missing
  // persisted subscription_id to the account's current active_subscription_id!
  const mergedSnapshotMap = new Map<
    string,
    { snap: QuotaSnapshotDTO; canonKey: string; isStored: boolean }
  >();
  const addSnap = (q: QuotaSnapshotDTO, isStored: boolean) => {
    const canonKey = computeCanonicalAccountKey({
      upstreamAccountId: q.upstream_account_id,
      proxyInstanceId: q.proxy_instance_id || params.activeProxyInstanceId,
      providerId: q.provider_id,
      authId: q.auth_id,
      authIndex: q.auth_index,
      accountId: q.account_id,
      reconciledMap: params.reconciledKeys,
    });
    const resolvedAcctId =
      q.upstream_account_id || (canonKey.startsWith('acct:') ? canonKey.slice(5) : '');
    const linkedAcct = resolvedAcctId ? acctById.get(resolvedAcctId) : undefined;
    const normalizedSnap: QuotaSnapshotDTO = {
      ...q,
      upstream_account_id: resolvedAcctId,
      proxy_instance_id:
        q.proxy_instance_id || linkedAcct?.proxy_instance_id || params.activeProxyInstanceId || undefined,
      subscription_id: q.subscription_id || undefined,
    };
    const dedupKey = `${canonKey}|${normalizedSnap.window_kind}|${normalizedSnap.unit_label || 'percent'}|${normalizedSnap.model_scope || '*'}`;
    const prev = mergedSnapshotMap.get(dedupKey);
    // Authoritative stored snapshots win over temporary live snapshots on timestamp ties.
    const shouldReplace =
      !prev ||
      (prev.isStored && !isStored
        ? normalizedSnap.observed_at_ms > prev.snap.observed_at_ms
        : normalizedSnap.observed_at_ms >= prev.snap.observed_at_ms);
    if (shouldReplace) {
      mergedSnapshotMap.set(dedupKey, { snap: normalizedSnap, canonKey, isStored });
    }
  };
  for (const q of params.storedQuotas) addSnap(q, true);
  for (const q of params.liveRefreshSnapshots) addSnap(q, false);

  // Build Paid Subscription rows FIRST (every registered subscription is ALWAYS present!)
  const subRowsMap = new Map<string, FleetSeatRow>();
  if (params.hasAnalytics) {
    const acctsBySub = new Map<string, UpstreamAccountDTO[]>();
    for (const a of params.upstreamAccounts) {
      if (a.active_subscription_id) {
        const list = acctsBySub.get(a.active_subscription_id) ?? [];
        list.push(a);
        acctsBySub.set(a.active_subscription_id, list);
      }
    }
    for (const sub of params.subscriptions) {
      const linkedAccts = acctsBySub.get(sub.id) ?? [];
      const credNames = new Set<string>();
      for (const info of credInfoByCanonKey.values()) {
        if (info.subscriptionId === sub.id) {
          info.credNames.forEach((n) => credNames.add(n));
        }
      }
      subRowsMap.set(sub.id, {
        key: `sub:${sub.id}`,
        isSubscription: true,
        subscriptionId: sub.id,
        proxyInstanceId: linkedAccts[0]?.proxy_instance_id || params.activeProxyInstanceId,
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
        exhaustedModelPools: [],
        mostConstrained: null,
        minRemainingPct: null,
        nearestResetMs: null,
        lastObservedAtMs: null,
        fleetStatus: 'unknown',
        statusLabel: 'Awaiting refresh',
        matchingCredNames: Array.from(credNames),
      });
    }
  }

  // Unassigned / Idle account rows keyed strictly by canonicalAccountKey (`acct:...` or `cred:...`)
  const unassignedMap = new Map<string, FleetSeatRow>();

  const ensureUnassignedRow = (
    canonKey: string,
    seed: {
      upstreamAccountId: string;
      providerId: string;
      proxyInstanceId: string;
      label: string;
      planType?: string;
      credNames?: string[];
    }
  ): FleetSeatRow => {
    let row = unassignedMap.get(canonKey);
    if (!row) {
      row = {
        key: canonKey,
        isSubscription: false,
        subscriptionId: '',
        proxyInstanceId: seed.proxyInstanceId,
        upstreamAccountIds: seed.upstreamAccountId ? [seed.upstreamAccountId] : [],
        title: seed.label || seed.upstreamAccountId || canonKey,
        providerId: seed.providerId.toLowerCase() || 'unknown',
        planType: seed.planType || '',
        accountLabel: seed.label || seed.upstreamAccountId || canonKey,
        snapshots: [],
        planWindows: [],
        fiveHourLeft: null,
        sevenDayLeft: null,
        monthlyLeft: null,
        exhaustedModelPools: [],
        mostConstrained: null,
        minRemainingPct: null,
        nearestResetMs: null,
        lastObservedAtMs: null,
        fleetStatus: 'unknown',
        statusLabel: 'Awaiting refresh',
        matchingCredNames: [...(seed.credNames ?? [])],
      };
      unassignedMap.set(canonKey, row);
    } else {
      if (seed.upstreamAccountId && !row.upstreamAccountIds.includes(seed.upstreamAccountId)) {
        row.upstreamAccountIds.push(seed.upstreamAccountId);
      }
      if (!row.planType && seed.planType) row.planType = seed.planType;
      for (const n of seed.credNames ?? []) {
        if (!row.matchingCredNames.includes(n)) row.matchingCredNames.push(n);
      }
    }
    return row;
  };

  // Seed unlinked management credentials (1 row per unique canonical key)
  for (const info of credInfoByCanonKey.values()) {
    if (info.subscriptionId && subRowsMap.has(info.subscriptionId)) continue;
    ensureUnassignedRow(info.canonicalKey, {
      upstreamAccountId: info.upstreamAccountId,
      providerId: info.providerId,
      proxyInstanceId: info.proxyInstanceId,
      label: info.label,
      credNames: info.credNames,
    });
  }

  // Attach merged snapshots to either their paid subscription row OR their single canonical unassigned row
  for (const { snap, canonKey } of mergedSnapshotMap.values()) {
    const subId = snap.subscription_id && subById.has(snap.subscription_id) ? snap.subscription_id : '';
    if (subId && subRowsMap.has(subId)) {
      const subRow = subRowsMap.get(subId)!;
      subRow.snapshots.push(snap);
      if (!subRow.planType && snap.plan_type) subRow.planType = snap.plan_type;
      if (snap.upstream_account_id && !subRow.upstreamAccountIds.includes(snap.upstream_account_id)) {
        subRow.upstreamAccountIds.push(snap.upstream_account_id);
      }
      // Remove only an empty placeholder row; preserve any historical unassigned observations!
      const existingUnassigned = unassignedMap.get(canonKey);
      if (existingUnassigned && existingUnassigned.snapshots.length === 0) {
        unassignedMap.delete(canonKey);
      }
    } else {
      const acct = snap.upstream_account_id ? acctById.get(snap.upstream_account_id) : undefined;
      const credInfo = credInfoByCanonKey.get(canonKey);
      const row = ensureUnassignedRow(canonKey, {
        upstreamAccountId: snap.upstream_account_id,
        providerId: snap.provider_id || acct?.provider_id || credInfo?.providerId || 'unknown',
        proxyInstanceId: snap.proxy_instance_id || acct?.proxy_instance_id || credInfo?.proxyInstanceId || '',
        label: snap.account_label || acct?.account_label || credInfo?.label || snap.upstream_account_id || canonKey,
        planType: snap.plan_type,
        credNames: credInfo?.credNames,
      });
      row.snapshots.push(snap);
    }
  }

  // Attach refresh results using the EXACT same canonical key
  for (const r of Object.values(params.refreshResults)) {
    const canonKey = computeCanonicalAccountKey({
      upstreamAccountId: r.upstreamAccountId,
      proxyInstanceId: r.proxyInstanceId || params.activeProxyInstanceId,
      providerId: r.providerId,
      fileName: r.credentialName,
      reconciledMap: params.reconciledKeys,
    });
    const resolvedAcctId =
      r.upstreamAccountId || (canonKey.startsWith('acct:') ? canonKey.slice(5) : '');
    const linkedSub =
      r.subscriptionId ||
      (resolvedAcctId ? acctById.get(resolvedAcctId)?.active_subscription_id ?? '' : '');

    if (linkedSub && subRowsMap.has(linkedSub)) {
      const subRow = subRowsMap.get(linkedSub)!;
      subRow.refreshResult = r;
      if (!subRow.matchingCredNames.includes(r.credentialName)) {
        subRow.matchingCredNames.push(r.credentialName);
      }
      const existingUnassigned = unassignedMap.get(canonKey);
      if (existingUnassigned && existingUnassigned.snapshots.length === 0) {
        unassignedMap.delete(canonKey);
      }
    } else {
      const keyForResult = params.reconciledKeys.get(r.credentialKey) ?? (resolvedAcctId ? `acct:${resolvedAcctId}` : r.credentialKey);
      const row = ensureUnassignedRow(keyForResult, {
        upstreamAccountId: resolvedAcctId,
        providerId: r.providerId,
        proxyInstanceId: r.proxyInstanceId || params.activeProxyInstanceId,
        label: r.accountLabel || r.credentialName,
        planType: r.planType ?? undefined,
        credNames: [r.credentialName],
      });
      row.refreshResult = r;
    }
  }

  const finalizeRow = (row: FleetSeatRow): FleetSeatRow => {
    const normalized = sortNormalizedWindows(
      row.snapshots.map((s) => normalizeQuotaWindow(s, nowMs))
    );
    const planWindows = normalized.filter((w) => !w.isGenericRateLimit);
    const classified = classifySeatQuotaStatus(planWindows);

    const validActive = planWindows.filter((w) => !w.isExpired && w.remainingPct !== null);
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

    return {
      ...row,
      planWindows,
      fiveHourLeft: classified.fiveHourLeft,
      sevenDayLeft: classified.sevenDayLeft,
      monthlyLeft: classified.monthlyLeft,
      exhaustedModelPools: classified.exhaustedModelPools,
      mostConstrained,
      minRemainingPct,
      nearestResetMs,
      lastObservedAtMs,
      fleetStatus: classified.status,
      statusLabel: classified.label,
    };
  };

  const subscriptionRows = Array.from(subRowsMap.values()).map(finalizeRow);
  const unassignedRows = Array.from(unassignedMap.values()).map(finalizeRow);

  // Provider summary counts ONLY paid subscriptions when Analytics is active (never inflating paid count with unassigned creds!)
  const summarySource = params.hasAnalytics ? subscriptionRows : unassignedRows;
  const byProvider = new Map<string, FleetProviderSummaryRow>();
  for (const r of summarySource) {
    const p = r.providerId || 'unknown';
    const cur = byProvider.get(p) ?? {
      provider: p,
      seats: 0,
      available: 0,
      constrained: 0,
      partiallyRestricted: 0,
      exhausted: 0,
      stale: 0,
      unknown: 0,
    };
    cur.seats++;
    if (r.fleetStatus === 'partially_restricted') cur.partiallyRestricted++;
    else cur[r.fleetStatus]++;
    byProvider.set(p, cur);
  }
  const providerSummary = Array.from(byProvider.values()).sort(
    (a, b) => b.seats - a.seats || a.provider.localeCompare(b.provider)
  );
  if (providerSummary.length > 0) {
    providerSummary.push({
      provider: 'Total',
      seats: providerSummary.reduce((a, b) => a + b.seats, 0),
      available: providerSummary.reduce((a, b) => a + b.available, 0),
      constrained: providerSummary.reduce((a, b) => a + b.constrained, 0),
      partiallyRestricted: providerSummary.reduce((a, b) => a + b.partiallyRestricted, 0),
      exhausted: providerSummary.reduce((a, b) => a + b.exhausted, 0),
      stale: providerSummary.reduce((a, b) => a + b.stale, 0),
      unknown: providerSummary.reduce((a, b) => a + b.unknown, 0),
    });
  }

  return {
    subscriptionRows,
    unassignedRows,
    providerSummary,
  };
}
