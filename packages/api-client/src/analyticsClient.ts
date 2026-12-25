import type {
  AnalyticsHealthResponse,
  ClientIdentityDTO,
  PricingScheduleDTO,
  SubscriptionDTO,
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

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.apiToken) headers.Authorization = `Bearer ${this.apiToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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

  public listPricing(): Promise<{ schedules: PricingScheduleDTO[] }> {
    return this.req('GET', '/api/v1/pricing');
  }

  public upsertPricing(schedule: PricingScheduleDTO): Promise<PricingScheduleDTO> {
    return this.req('PUT', `/api/v1/pricing/${encodeURIComponent(schedule.id)}`, schedule);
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

  public hashClientKey(rawKey: string): Promise<{ client_key_hash: string }> {
    return this.req('POST', '/api/v1/client-identities/hash', { raw_key: rawKey });
  }

  public triggerBackup(): Promise<{ ok: boolean; backup_file: string }> {
    return this.req('POST', '/api/v1/backup');
  }

  public listRequests(params: {
    startMs: number;
    endMs: number;
    limit?: number;
    offset?: number;
    query?: string;
    status?: string;
  }): Promise<{ total: number; events: Array<Record<string, unknown>> }> {
    const qs = new URLSearchParams({
      start_ms: String(params.startMs),
      end_ms: String(params.endMs),
      limit: String(params.limit ?? 50),
      offset: String(params.offset ?? 0),
    });
    if (params.query) qs.set('q', params.query);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    return this.req('GET', `/api/v1/requests?${qs.toString()}`);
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
