import type {
  AccountLinkPreviewResponse,
  AnalyticsHealthResponse,
  BillingPeriodDTO,
  ClientIdentityDTO,
  PortableImportResponseDTO,
  PortableRegistryBundleDTO,
  PricingScheduleDTO,
  PricingSyncRunDTO,
  PricingSyncStatusResponse,
  QuotaBackfillStatus,
  QuotaSnapshotDTO,
  RepriceJobDTO,
  RepricePreviewResponse,
  RepriceRequestDTO,
  SubscriptionChargeDTO,
  SubscriptionDTO,
  UnpricedObservedModelDTO,
  UpstreamAccountDTO,
} from '@cliproxy-finops/analytics-contracts';

export interface AnalyticsClientOptions {
  baseUrl: string;
  apiToken?: string;
  fetchImpl?: typeof fetch;
}

export class AnalyticsClient {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnalyticsClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiToken = options.apiToken ?? '';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.apiToken) headers.Authorization = `Bearer ${this.apiToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Analytics API ${method} ${path} failed (${res.status}): ${msg}`);
    }
    return (await res.json()) as T;
  }

  public getLiveness(): Promise<{ status: string }> {
    return this.req('GET', '/api/v1/health');
  }

  /** Authenticated status & collector telemetry check (used by Sign-In to validate API token). */
  public getStatus(): Promise<AnalyticsHealthResponse> {
    return this.req('GET', '/api/v1/status');
  }

  /** @deprecated Prefer getStatus() for authenticated metrics or getLiveness() for health checks. */
  public getHealth(): Promise<AnalyticsHealthResponse> {
    return this.getStatus();
  }

  public getSummary(params: {
    startMs: number;
    endMs: number;
    providerId?: string;
    subscriptionId?: string;
    harnessId?: string;
    projectId?: string;
    allocationMethod?: string;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({
      start_ms: String(params.startMs),
      end_ms: String(params.endMs),
    });
    if (params.providerId && params.providerId !== 'all') qs.set('provider_id', params.providerId);
    if (params.subscriptionId && params.subscriptionId !== 'all')
      qs.set('subscription_id', params.subscriptionId);
    if (params.harnessId && params.harnessId !== 'all') qs.set('harness_id', params.harnessId);
    if (params.projectId && params.projectId !== 'all') qs.set('project_id', params.projectId);
    if (params.allocationMethod && params.allocationMethod !== 'subscription_default') {
      qs.set('allocation_method', params.allocationMethod);
    }
    return this.req('GET', `/api/v1/summary?${qs.toString()}`);
  }

  public listSubscriptions(): Promise<{ subscriptions: SubscriptionDTO[] }> {
    return this.req('GET', '/api/v1/subscriptions');
  }

  public upsertSubscription(sub: SubscriptionDTO): Promise<SubscriptionDTO> {
    return this.req('PUT', `/api/v1/subscriptions/${encodeURIComponent(sub.id)}`, sub);
  }

  public listBillingPeriods(subscriptionId: string): Promise<{ billing_periods: BillingPeriodDTO[] }> {
    return this.req('GET', `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/billing-periods`);
  }

  /** Idempotent create-or-get billing period (never overwrites existing confirmed_total_micros). */
  public createBillingPeriod(
    subscriptionId: string,
    bp: Omit<BillingPeriodDTO, 'id' | 'subscription_id'> & { id?: string }
  ): Promise<BillingPeriodDTO> {
    return this.req('POST', `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/billing-periods`, bp);
  }

  public upsertBillingPeriod(bp: BillingPeriodDTO): Promise<BillingPeriodDTO> {
    return this.req('PUT', `/api/v1/billing-periods/${encodeURIComponent(bp.id)}`, bp);
  }

  public listBillingPeriodCharges(billingPeriodId: string): Promise<{ charges: SubscriptionChargeDTO[] }> {
    return this.req('GET', `/api/v1/billing-periods/${encodeURIComponent(billingPeriodId)}/charges`);
  }

  public confirmBillingPeriod(
    billingPeriodId: string,
    confirmedTotalMicros: number,
    status: 'closed' | 'reconciled' = 'reconciled'
  ): Promise<{ id: string; confirmed_total_micros: number; status: string }> {
    return this.req('POST', `/api/v1/billing-periods/${encodeURIComponent(billingPeriodId)}/confirm`, {
      confirmed_total_micros: confirmedTotalMicros,
      status,
    });
  }

  public addSubscriptionCharge(
    billingPeriodId: string,
    charge: Omit<SubscriptionChargeDTO, 'billing_period_id'>
  ): Promise<SubscriptionChargeDTO> {
    return this.req(
      'POST',
      `/api/v1/billing-periods/${encodeURIComponent(billingPeriodId)}/charges`,
      charge
    );
  }

  public listUpstreamAccounts(): Promise<{ accounts: UpstreamAccountDTO[] }> {
    return this.req('GET', '/api/v1/upstream-accounts');
  }

  public upsertUpstreamAccount(account: UpstreamAccountDTO): Promise<UpstreamAccountDTO> {
    return this.req('PUT', `/api/v1/upstream-accounts/${encodeURIComponent(account.id)}`, account);
  }

  public previewAccountSubscriptionLink(
    accountId: string,
    payload: {
      subscription_id: string;
      effective_mode?: 'now' | 'first_activity' | 'subscription_activation' | 'custom';
      effective_from_ms?: number;
      backfill_unlinked?: boolean;
    }
  ): Promise<AccountLinkPreviewResponse> {
    return this.req(
      'POST',
      `/api/v1/upstream-accounts/${encodeURIComponent(accountId)}/subscription-link/preview`,
      payload
    );
  }

  public linkAccountSubscription(
    accountId: string,
    payload: {
      subscription_id: string;
      effective_mode?: 'now' | 'first_activity' | 'subscription_activation' | 'custom';
      effective_from_ms?: number;
      backfill_unlinked?: boolean;
    }
  ): Promise<{
    link_id: string;
    upstream_account_id: string;
    subscription_id: string;
    effective_from_ms: number;
    backfilled_events: number;
  }> {
    return this.req(
      'POST',
      `/api/v1/upstream-accounts/${encodeURIComponent(accountId)}/subscription-link`,
      payload
    );
  }

  public listQuotas(): Promise<{
    quotas: QuotaSnapshotDTO[];
    quota_backfill?: QuotaBackfillStatus;
  }> {
    return this.req('GET', '/api/v1/quotas');
  }

  public recordQuotaSnapshot(snapshot: QuotaSnapshotDTO): Promise<{ ok: boolean }> {
    return this.req('POST', '/api/v1/quotas', snapshot);
  }

  public recordQuotaSnapshotsBatch(snapshots: QuotaSnapshotDTO[]): Promise<{
    ok: boolean;
    recorded: number;
    failed?: number;
    errors?: Array<{ index: number; upstream_account_id: string; window_kind: string; error: string }>;
    resolved_account_ids?: string[];
  }> {
    return this.req('POST', '/api/v1/quotas/batch', { snapshots });
  }

  public runQuotaBackfill(fullRescan = false): Promise<{
    ok: boolean;
    quota_backfill: QuotaBackfillStatus;
  }> {
    return this.req('POST', '/api/v1/admin/quota-backfill', { full_rescan: fullRescan });
  }

  public listPricing(options?: {
    filter?: string;
    includeSuperseded?: boolean;
  }): Promise<{
    schedules: PricingScheduleDTO[];
    unpriced_models?: UnpricedObservedModelDTO[];
    sync_status?: PricingSyncStatusResponse;
  }> {
    const qs = new URLSearchParams();
    if (options?.filter && options.filter !== 'all') qs.set('filter', options.filter);
    if (options?.includeSuperseded) qs.set('include_superseded', 'true');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.req('GET', `/api/v1/pricing${suffix}`);
  }

  public upsertPricing(schedule: PricingScheduleDTO): Promise<PricingScheduleDTO> {
    return this.req('PUT', `/api/v1/pricing/${encodeURIComponent(schedule.id)}`, schedule);
  }

  public deletePricing(id: string): Promise<{ deleted: string }> {
    return this.req('DELETE', `/api/v1/pricing/${encodeURIComponent(id)}`);
  }

  public getPricingSyncStatus(): Promise<PricingSyncStatusResponse> {
    return this.req('GET', '/api/v1/pricing/sync/status');
  }

  public triggerPricingSync(): Promise<PricingSyncRunDTO> {
    return this.req('POST', '/api/v1/pricing/sync');
  }

  public listPricingSyncRuns(limit = 20): Promise<{ runs: PricingSyncRunDTO[] }> {
    return this.req('GET', `/api/v1/pricing/sync/runs?limit=${encodeURIComponent(String(limit))}`);
  }

  public previewReprice(payload: RepriceRequestDTO = {}): Promise<RepricePreviewResponse> {
    return this.req('POST', '/api/v1/pricing/reprice/preview', payload);
  }

  public executeReprice(
    payload: RepriceRequestDTO
  ): Promise<{ repriced: number; job: RepriceJobDTO }> {
    return this.req('POST', '/api/v1/pricing/reprice', payload);
  }

  public listRepriceJobs(): Promise<{ jobs: RepriceJobDTO[] }> {
    return this.req('GET', '/api/v1/pricing/reprice/jobs');
  }

  public listClientIdentities(): Promise<{ identities: ClientIdentityDTO[] }> {
    return this.req('GET', '/api/v1/client-identities');
  }

  public upsertClientIdentity(identity: ClientIdentityDTO): Promise<ClientIdentityDTO> {
    return this.req(
      'PUT',
      `/api/v1/client-identities/${encodeURIComponent(identity.id)}`,
      identity
    );
  }

  public deleteClientIdentity(id: string): Promise<{ deleted: string }> {
    return this.req('DELETE', `/api/v1/client-identities/${encodeURIComponent(id)}`);
  }

  public hashClientKey(rawKey: string): Promise<{ client_key_hash: string }> {
    return this.req('POST', '/api/v1/client-identities/hash', { raw_key: rawKey });
  }

  public triggerBackup(): Promise<{
    ok: boolean;
    backup_file: string;
    driver?: string;
    created_at_ms?: number;
    size_bytes?: number;
    persistence_note?: string;
  }> {
    return this.req('POST', '/api/v1/backup');
  }

  public importPortableRegistry(
    bundle: PortableRegistryBundleDTO,
    dryRun = false
  ): Promise<PortableImportResponseDTO> {
    return this.req('POST', '/api/v1/portability/import', {
      dry_run: dryRun,
      bundle,
    });
  }

  public listRequests(
    params: {
      startMs: number;
      endMs: number;
      limit?: number;
      offset?: number;
      cursor?: string;
      snapshotMaxId?: number;
      query?: string;
      status?: string;
      providerId?: string;
      subscriptionId?: string;
      harnessId?: string;
      projectId?: string;
    },
    signal?: AbortSignal
  ): Promise<{
    total: number;
    snapshot_max_id?: number;
    next_cursor?: string;
    has_more?: boolean;
    events: Array<Record<string, unknown>>;
  }> {
    const qs = new URLSearchParams({
      start_ms: String(params.startMs),
      end_ms: String(params.endMs),
      limit: String(params.limit ?? 50),
    });
    if (params.cursor) {
      qs.set('cursor', params.cursor);
    } else if (params.offset && params.offset > 0) {
      qs.set('offset', String(params.offset));
    }
    if (params.snapshotMaxId && params.snapshotMaxId > 0) {
      qs.set('snapshot_max_id', String(params.snapshotMaxId));
    }
    if (params.query) qs.set('q', params.query);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.providerId && params.providerId !== 'all') qs.set('provider_id', params.providerId);
    if (params.subscriptionId && params.subscriptionId !== 'all')
      qs.set('subscription_id', params.subscriptionId);
    if (params.harnessId && params.harnessId !== 'all') qs.set('harness_id', params.harnessId);
    if (params.projectId && params.projectId !== 'all') qs.set('project_id', params.projectId);
    return this.req('GET', `/api/v1/requests?${qs.toString()}`, undefined, signal);
  }

  /**
   * Authenticates SSE via a single-use short-lived ticket when apiToken is set,
   * avoiding leaking permanent Bearer tokens into URL query strings.
   * Re-mints a fresh ticket with bounded exponential backoff on transient disconnects.
   */
  public subscribeLive(onEvent: (data: Record<string, unknown>) => void): () => void {
    let closed = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const scheduleReconnect = () => {
      if (closed || retryTimer) return;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15_000);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (closed) return;
      let url = `${this.baseUrl}/api/v1/stream/live`;
      if (this.apiToken) {
        try {
          const { ticket } = await this.req<{ ticket: string }>('POST', '/api/v1/stream/ticket');
          url = `${url}?ticket=${encodeURIComponent(ticket)}`;
        } catch {
          scheduleReconnect();
          return;
        }
      }
      if (closed) return;
      es = new EventSource(url);
      es.onopen = () => {
        backoffMs = 1000;
      };
      es.onmessage = (evt) => {
        try {
          onEvent(JSON.parse(evt.data));
        } catch {
          // ignore malformed keepalive
        }
      };
      es.onerror = () => {
        es?.close();
        es = null;
        scheduleReconnect();
      };
    };

    void connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      es?.close();
    };
  }
}
