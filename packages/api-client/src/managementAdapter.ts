import type { ApiVersion, ManagementCapabilities } from '@cliproxy-finops/analytics-contracts';

export interface ManagementAdapterOptions {
  baseUrl: string;
  managementKey: string;
  fetchImpl?: typeof fetch;
}

export class ManagementApiError extends Error {
  public readonly status: number;
  public readonly endpoint: string;

  constructor(message: string, status: number, endpoint: string) {
    super(message);
    this.name = 'ManagementApiError';
    this.status = status;
    this.endpoint = endpoint;
  }
}

/**
 * Version-aware CLIProxyAPI Management API Adapter.
 * Targets /v8/management as primary and automatically falls back to /v0/management
 * on pre-v8 servers (scheduled for upstream retirement Jan 1, 2027).
 */
export class ManagementApiAdapter {
  private baseUrl: string;
  private managementKey: string;
  private readonly fetchImpl: typeof fetch;
  private detectedVersion: ApiVersion | null = null;
  private capabilities: ManagementCapabilities | null = null;

  constructor(options: ManagementAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.managementKey = options.managementKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  public getCapabilities(): ManagementCapabilities | null {
    return this.capabilities;
  }

  public async detectCapabilities(): Promise<ManagementCapabilities> {
    const v8Res = await this.rawRequest('GET', '/v8/management/config');
    if (v8Res.ok) {
      this.detectedVersion = 'v8';
      this.capabilities = {
        apiVersion: 'v8',
        baseUrl: this.baseUrl,
        serverVersion: v8Res.headers.get('x-cpa-version') ?? v8Res.headers.get('x-server-version'),
        buildDate: v8Res.headers.get('x-cpa-build-date'),
        supportsPlugin: v8Res.headers.get('x-cpa-plugin-support') !== 'false',
        homeModeDetected: false,
        v0DeprecationWarning: false,
      };
      return this.capabilities;
    }

    if (v8Res.status === 401 || v8Res.status === 403) {
      throw new ManagementApiError('Management key authentication rejected', v8Res.status, '/v8/management/config');
    }

    // Probe legacy /v0/management/config
    const v0Res = await this.rawRequest('GET', '/v0/management/config');
    if (v0Res.ok) {
      this.detectedVersion = 'v0';
      this.capabilities = {
        apiVersion: 'v0',
        baseUrl: this.baseUrl,
        serverVersion: v0Res.headers.get('x-cpa-version') ?? v0Res.headers.get('x-server-version'),
        buildDate: v0Res.headers.get('x-cpa-build-date'),
        supportsPlugin: false,
        homeModeDetected: false,
        v0DeprecationWarning: true,
      };
      return this.capabilities;
    }

    this.detectedVersion = 'unavailable';
    this.capabilities = {
      apiVersion: 'unavailable',
      baseUrl: this.baseUrl,
      serverVersion: null,
      buildDate: null,
      supportsPlugin: false,
      homeModeDetected: v8Res.status === 404 && v0Res.status === 404,
      v0DeprecationWarning: false,
    };
    return this.capabilities;
  }

  private async ensureVersion(): Promise<'v8' | 'v0'> {
    if (this.detectedVersion === 'v8' || this.detectedVersion === 'v0') {
      return this.detectedVersion;
    }
    const caps = await this.detectCapabilities();
    if (caps.apiVersion === 'unavailable') {
      throw new ManagementApiError(
        'CLIProxyAPI Management API unavailable (disabled or Home/cluster mode)',
        404,
        '/v8/management/config'
      );
    }
    return caps.apiVersion;
  }

  private async rawRequest(
    method: string,
    fullPath: string,
    body?: unknown,
    contentType = 'application/json'
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.managementKey) {
      headers.Authorization = `Bearer ${this.managementKey}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = contentType;
    }
    return this.fetchImpl(`${this.baseUrl}${fullPath}`, {
      method,
      headers,
      body:
        body === undefined
          ? undefined
          : contentType === 'application/json'
          ? JSON.stringify(body)
          : String(body),
    });
  }

  private async jsonRequest<T>(
    method: string,
    v8Path: string,
    v0Path: string,
    body?: unknown
  ): Promise<T> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? `/v8/management${v8Path}` : `/v0/management${v0Path}`;
    const res = await this.rawRequest(method, path, body);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  // Configuration
  public getConfig(): Promise<Record<string, unknown>> {
    return this.jsonRequest('GET', '/config', '/config');
  }

  public patchConfig(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.jsonRequest('PATCH', '/config', '/config', patch);
  }

  public async getConfigYaml(): Promise<string> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? '/v8/management/config.yaml' : '/v0/management/config.yaml';
    const res = await this.rawRequest('GET', path);
    if (!res.ok) throw new ManagementApiError(`HTTP ${res.status}`, res.status, path);
    return res.text();
  }

  public async putConfigYaml(yaml: string): Promise<void> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? '/v8/management/config.yaml' : '/v0/management/config.yaml';
    const res = await this.rawRequest('PUT', path, yaml, 'application/x-yaml');
    if (!res.ok) throw new ManagementApiError(`HTTP ${res.status}`, res.status, path);
  }

  // Credentials & OAuth
  public listCredentials(): Promise<{ files?: Array<Record<string, unknown>> }> {
    return this.jsonRequest('GET', '/credentials', '/auth-files');
  }

  public patchCredentialStatus(name: string, disabled: boolean): Promise<unknown> {
    return this.jsonRequest('PATCH', '/credentials/status', '/auth-files/status', {
      name,
      disabled,
    });
  }

  public patchCredentialFields(name: string, fields: Record<string, unknown>): Promise<unknown> {
    return this.jsonRequest('PATCH', '/credentials/fields', '/auth-files/fields', {
      name,
      ...fields,
    });
  }

  public refreshCredentials(): Promise<unknown> {
    return this.jsonRequest('POST', '/credentials/refresh', '/auth-files/refresh');
  }

  public verifyCredential(name: string): Promise<unknown> {
    return this.jsonRequest('POST', '/credentials/verify', '/auth-files/refresh', { name });
  }

  public startOAuth(provider: string): Promise<{ url?: string; state?: string }> {
    const v0Map: Record<string, string> = {
      anthropic: '/anthropic-auth-url',
      claude: '/anthropic-auth-url',
      codex: '/codex-auth-url',
      antigravity: '/antigravity-auth-url',
      kimi: '/kimi-auth-url',
    };
    return this.jsonRequest(
      'GET',
      `/oauth/auth-url?provider=${encodeURIComponent(provider)}`,
      v0Map[provider] ?? '/anthropic-auth-url'
    );
  }

  public getOAuthStatus(state: string): Promise<{ status: string; error?: string }> {
    return this.jsonRequest(
      'GET',
      `/oauth/status?state=${encodeURIComponent(state)}`,
      `/get-auth-status?state=${encodeURIComponent(state)}`
    );
  }

  // Routing & Models
  public resetCooldown(payload: Record<string, unknown> = {}): Promise<unknown> {
    return this.jsonRequest('POST', '/routing/cooldown/reset', '/reset-quota', payload);
  }

  public refreshModels(): Promise<unknown> {
    return this.jsonRequest('POST', '/models/refresh', '/models/refresh');
  }

  // Plugins
  public listPlugins(): Promise<{ plugins?: Array<Record<string, unknown>> }> {
    return this.jsonRequest('GET', '/plugins', '/plugins');
  }

  public listPluginStore(): Promise<{ plugins?: Array<Record<string, unknown>> }> {
    return this.jsonRequest('GET', '/plugins/store', '/plugins/store');
  }

  public installPluginFromStore(pluginId: string): Promise<unknown> {
    return this.jsonRequest(
      'POST',
      `/plugins/store/${encodeURIComponent(pluginId)}/install`,
      `/plugins/store/${encodeURIComponent(pluginId)}/install`
    );
  }

  public async getPluginHealth(pluginId: string): Promise<Record<string, unknown>> {
    try {
      return await this.jsonRequest(
        'GET',
        `/${encodeURIComponent(pluginId)}/health`,
        `/${encodeURIComponent(pluginId)}/health`
      );
    } catch {
      const path = `/v0/management/${encodeURIComponent(pluginId)}/health`;
      const res = await this.rawRequest('GET', path);
      if (!res.ok) throw new ManagementApiError(`HTTP ${res.status}`, res.status, path);
      return (await res.json()) as Record<string, unknown>;
    }
  }

  // Observability & Logs
  public getInFlightRequests(): Promise<Record<string, unknown>> {
    return this.jsonRequest('GET', '/observability/requests/in-flight', '/usage');
  }

  public getLogs(after?: number): Promise<{ lines?: string[] }> {
    const q = after ? `?after=${after}` : '';
    return this.jsonRequest('GET', `/observability/logs${q}`, `/logs${q}`);
  }

  public getServerId(): Promise<{ server_id?: string }> {
    return this.jsonRequest('GET', '/server/server-id', '/server-id');
  }

  public getLatestVersion(): Promise<{ latest_version?: string }> {
    return this.jsonRequest('GET', '/server/latest-version', '/latest-version');
  }

  public proxyApiCall(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.jsonRequest('POST', '/requests/api-call', '/api-call', payload);
  }
}
