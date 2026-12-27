import type {
  ApiVersion,
  ManagementCapabilities,
  PluginConfigField,
  PluginListEntry,
  PluginListResponse,
  PluginMenu,
  PluginMetadata,
  PluginOAuthProviderEntry,
} from '@cliproxy-finops/analytics-contracts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const asStr = (v: unknown): string => (v === undefined || v === null ? '' : String(v));

const pluginEntities: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&#34;': '"',
  '&#39;': "'",
};
const decodeEntityText = (v: unknown): string =>
  asStr(v)
    .replace(/&(?:amp|lt|gt|#34|#39);/g, (e) => pluginEntities[e] ?? e)
    .trim();

function normalizeConfigFields(value: unknown): PluginConfigField[] {
  if (!Array.isArray(value)) return [];
  const out: PluginConfigField[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const name = asStr(item.name).trim();
    if (!name) continue;
    const enumValues = Array.isArray(item.enum_values)
      ? item.enum_values.map((e) => asStr(e)).filter(Boolean)
      : [];
    out.push({
      name,
      type: asStr(item.type).trim() || 'string',
      enumValues,
      description: asStr(item.description).trim(),
    });
  }
  return out;
}

function normalizePluginMenus(value: unknown): PluginMenu[] {
  if (!Array.isArray(value)) return [];
  const out: PluginMenu[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const path = asStr(item.path).trim();
    const menu = asStr(item.menu).trim();
    if (!path && !menu) continue;
    out.push({ path, menu, description: asStr(item.description).trim() });
  }
  return out;
}

function normalizePluginMetadata(value: unknown): PluginMetadata | null {
  if (!isRecord(value)) return null;
  const name = asStr(value.name).trim();
  const version = asStr(value.version).trim();
  const author = asStr(value.author).trim();
  const githubRepository = asStr(value.github_repository).trim();
  const logo = asStr(value.logo).trim();
  const configFields = normalizeConfigFields(value.config_fields);
  if (!name && !version && !author && !githubRepository && !logo && configFields.length === 0) {
    return null;
  }
  return { name, version, author, githubRepository, logo, configFields };
}

export function normalizePluginListResponse(raw: unknown): PluginListResponse {
  const source = isRecord(raw) ? raw : {};
  const list = Array.isArray(source.plugins) ? source.plugins : [];
  const plugins: PluginListEntry[] = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = asStr(item.id).trim();
    if (!id) continue;
    const metadata = normalizePluginMetadata(item.metadata);
    const configFields = normalizeConfigFields(item.config_fields);
    const oauthProvider = asStr(item.oauth_provider).trim().toLowerCase() || undefined;
    const oauthProviders = Array.isArray(item.oauth_providers)
      ? Array.from(
          new Set(
            item.oauth_providers
              .map((p) => asStr(p).trim().toLowerCase())
              .filter(Boolean)
          )
        )
      : [];
    const oauthProviderEntries: PluginOAuthProviderEntry[] = [];
    if (Array.isArray(item.oauth_provider_entries) && oauthProviders.length > 0) {
      for (const entry of item.oauth_provider_entries) {
        if (!isRecord(entry)) continue;
        const identifier = asStr(entry.identifier).trim().toLowerCase();
        if (!identifier || !oauthProviders.includes(identifier)) continue;
        if (oauthProviderEntries.some((e) => e.identifier === identifier)) continue;
        const name = decodeEntityText(entry.name);
        const logo = decodeEntityText(entry.logo);
        oauthProviderEntries.push({
          identifier,
          ...(name ? { name } : {}),
          ...(logo ? { logo } : {}),
        });
      }
    }
    const quotaProvider = asStr(item.quota_provider).trim().toLowerCase() || undefined;
    plugins.push({
      id,
      path: asStr(item.path).trim(),
      configured: item.configured === true,
      registered: item.registered === true,
      enabled: item.enabled !== false,
      effectiveEnabled: item.effective_enabled === true,
      supportsOAuth: item.supports_oauth === true,
      ...(oauthProvider ? { oauthProvider } : {}),
      ...(oauthProviders.length > 0 ? { oauthProviders } : {}),
      ...(oauthProviderEntries.length > 0 ? { oauthProviderEntries } : {}),
      supportsQuota: item.supports_quota === true,
      ...(quotaProvider ? { quotaProvider } : {}),
      logo: asStr(item.logo || metadata?.logo).trim(),
      configFields: configFields.length > 0 ? configFields : (metadata?.configFields ?? []),
      menus: normalizePluginMenus(item.menus),
      metadata,
    });
  }

  return {
    pluginsEnabled: source.plugins_enabled !== false,
    pluginsDir: asStr(source.plugins_dir).trim() || 'plugins',
    plugins,
  };
}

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

  public getBaseUrl(): string {
    return this.baseUrl;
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
    contentType = 'application/json',
    signal?: AbortSignal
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
      signal,
    });
  }

  private async jsonRequest<T>(
    method: string,
    v8Path: string,
    v0Path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? `/v8/management${v8Path}` : `/v0/management${v0Path}`;
    const res = await this.rawRequest(method, path, body, 'application/json', signal);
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

  public async downloadCredentialText(name: string, signal?: AbortSignal): Promise<string> {
    const ver = await this.ensureVersion();
    const encoded = encodeURIComponent(name);
    const path =
      ver === 'v8'
        ? `/v8/management/credentials/download?name=${encoded}`
        : `/v0/management/auth-files/download?name=${encoded}`;
    const res = await this.rawRequest('GET', path, undefined, 'application/json', signal);
    if (!res.ok) throw new ManagementApiError(`HTTP ${res.status}`, res.status, path);
    return res.text();
  }

  public getCredentialModels(name: string): Promise<{ models?: Array<{ id?: string }> }> {
    const encoded = encodeURIComponent(name);
    return this.jsonRequest(
      'GET',
      `/credentials/models?name=${encoded}`,
      `/get-auth-file-models?name=${encoded}`
    );
  }

  public getChannelModels(channel: string): Promise<{ models?: Array<{ id?: string }> }> {
    const encoded = encodeURIComponent(channel);
    return this.jsonRequest(
      'GET',
      `/routing/model-definitions/${encoded}`,
      `/model-definitions/${encoded}`
    );
  }

  public clearSessionAffinity(): Promise<unknown> {
    return this.jsonRequest('DELETE', '/routing/session-affinity', '/routing/session-affinity');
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
  public listPlugins(): Promise<{
    plugins_enabled?: boolean;
    plugins_dir?: string;
    plugins?: Array<Record<string, unknown>>;
  }> {
    return this.jsonRequest('GET', '/plugins', '/plugins');
  }

  public async listPluginsNormalized(): Promise<PluginListResponse> {
    const raw = await this.listPlugins();
    return normalizePluginListResponse(raw);
  }

  public getPluginConfig(id: string): Promise<Record<string, unknown>> {
    const enc = encodeURIComponent(id);
    return this.jsonRequest('GET', `/config/plugins/configs/${enc}`, `/config/plugins/configs/${enc}`);
  }

  public putPluginConfig(id: string, value: Record<string, unknown>): Promise<unknown> {
    const enc = encodeURIComponent(id);
    return this.jsonRequest(
      'PUT',
      `/config/plugins/configs/${enc}`,
      `/config/plugins/configs/${enc}`,
      value
    );
  }

  public updatePluginEnabled(id: string, enabled: boolean): Promise<unknown> {
    const enc = encodeURIComponent(id);
    return this.jsonRequest(
      'PUT',
      `/config/plugins/configs/${enc}/enabled`,
      `/config/plugins/configs/${enc}/enabled`,
      enabled
    );
  }

  public deletePlugin(id: string): Promise<Record<string, unknown>> {
    const enc = encodeURIComponent(id);
    return this.jsonRequest('DELETE', `/plugins/${enc}`, `/plugins/${enc}`);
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

  public proxyApiCall(
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest('POST', '/requests/api-call', '/api-call', payload, signal);
  }
}
