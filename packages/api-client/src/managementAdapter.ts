import type {
  ApiVersion,
  ManagementCapabilities,
  PluginConfigField,
  PluginListEntry,
  PluginListResponse,
  PluginManagementRoute,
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

export type ManagementOperation =
  | 'config.read'
  | 'config.patch'
  | 'config.yaml'
  | 'config.path'
  | 'config.apiKeysFamily'
  | 'config.accessApiKeys'
  | 'config.oauthExcluded'
  | 'config.oauthModelAlias'
  | 'routing.strategy'
  | 'routing.sessionAffinityClear'
  | 'routing.cooldownReset'
  | 'credentials.list'
  | 'credentials.upload'
  | 'credentials.delete'
  | 'credentials.download'
  | 'credentials.status'
  | 'credentials.fields'
  | 'credentials.refresh'
  | 'credentials.verify'
  | 'credentials.models'
  | 'credentials.recovery'
  | 'oauth.start'
  | 'oauth.callback'
  | 'oauth.status'
  | 'oauth.cancel'
  | 'oauth.import'
  | 'oauth.siwc'
  | 'models.refresh'
  | 'plugins.list'
  | 'plugins.config'
  | 'plugins.store'
  | 'observability.apiKeyUsage'
  | 'observability.inFlight'
  | 'observability.logs'
  | 'observability.errorLogs'
  | 'observability.requestLog'
  | 'server.id'
  | 'server.latestVersion'
  | 'requests.apiCall';

const OPERATION_SUPPORT: Record<'v8' | 'v0', Record<ManagementOperation, boolean>> = {
  v8: {
    'config.read': true,
    'config.patch': true,
    'config.yaml': true,
    'config.path': true,
    'config.apiKeysFamily': true,
    'config.accessApiKeys': true,
    'config.oauthExcluded': true,
    'config.oauthModelAlias': true,
    'routing.strategy': true,
    'routing.sessionAffinityClear': true,
    'routing.cooldownReset': true,
    'credentials.list': true,
    'credentials.upload': true,
    'credentials.delete': true,
    'credentials.download': true,
    'credentials.status': true,
    'credentials.fields': true,
    'credentials.refresh': true,
    'credentials.verify': true,
    'credentials.models': true,
    'credentials.recovery': true,
    'oauth.start': true,
    'oauth.callback': true,
    'oauth.status': true,
    'oauth.cancel': true,
    'oauth.import': true,
    'oauth.siwc': true,
    'models.refresh': true,
    'plugins.list': true,
    'plugins.config': true,
    'plugins.store': true,
    'observability.apiKeyUsage': true,
    'observability.inFlight': true,
    'observability.logs': true,
    'observability.errorLogs': true,
    'observability.requestLog': true,
    'server.id': true,
    'server.latestVersion': true,
    'requests.apiCall': true,
  },
  v0: {
    'config.read': true,
    'config.patch': false,
    'config.yaml': true,
    'config.path': false,
    'config.apiKeysFamily': true,
    'config.accessApiKeys': true,
    'config.oauthExcluded': true,
    'config.oauthModelAlias': true,
    'routing.strategy': true,
    'routing.sessionAffinityClear': false,
    'routing.cooldownReset': true,
    'credentials.list': true,
    'credentials.upload': true,
    'credentials.delete': true,
    'credentials.download': true,
    'credentials.status': true,
    'credentials.fields': true,
    'credentials.refresh': true,
    'credentials.verify': false,
    'credentials.models': true,
    'credentials.recovery': false,
    'oauth.start': true,
    'oauth.callback': true,
    'oauth.status': true,
    'oauth.cancel': false,
    'oauth.import': true,
    'oauth.siwc': false,
    'models.refresh': false,
    'plugins.list': true,
    'plugins.config': false,
    'plugins.store': true,
    'observability.apiKeyUsage': true,
    'observability.inFlight': false,
    'observability.logs': true,
    'observability.errorLogs': true,
    'observability.requestLog': true,
    'server.id': true,
    'server.latestVersion': true,
    'requests.apiCall': true,
  },
};

const V0_FAMILY_ENDPOINTS: Record<string, string> = {
  claude: '/claude-api-key',
  codex: '/codex-api-key',
  gemini: '/gemini-api-key',
  vertex: '/vertex-api-key',
  'openai-compatibility': '/openai-compatibility',
};

const V0_OAUTH_ENDPOINTS: Record<string, string> = {
  anthropic: '/anthropic-auth-url',
  claude: '/anthropic-auth-url',
  codex: '/codex-auth-url',
  antigravity: '/antigravity-auth-url',
  kimi: '/kimi-auth-url',
  'gemini-cli': '/gemini-cli-auth-url',
};

const V8_WEBUI_OAUTH_PROVIDERS = new Set<string>([
  'claude',
  'codex',
  'antigravity',
  'google-ultra',
  'xai',
  'devin',
]);

/**
 * CLIProxyAPI v8 `/v8/management/oauth/auth-url` and `/oauth/callback` dispatch
 * Anthropic OAuth under `provider=claude` (rejecting `anthropic` with `provider_not_found`).
 */
export function normalizeV8OAuthProvider(provider: string): string {
  const norm = provider.trim().toLowerCase();
  return norm === 'anthropic' ? 'claude' : norm;
}

export function parsePluginSupportHeader(headers: Headers, defaultWhenMissing: boolean): boolean {
  const raw = (
    headers.get('x-cpa-support-plugin') ??
    headers.get('x-cpa-plugin-support') ??
    ''
  )
    .trim()
    .toLowerCase();
  if (!raw) return defaultWhenMissing;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  return defaultWhenMissing;
}

async function parseJsonConfigObject(res: Response, endpoint: string): Promise<Record<string, unknown>> {
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const text = await res.text();
  const trimmed = text.trim();
  if (
    contentType.includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html')
  ) {
    throw new ManagementApiError(
      'Received an HTML page instead of CLIProxyAPI management JSON (check server URL or reverse-proxy auth)',
      502,
      endpoint,
      'invalid_response'
    );
  }
  let parsed: unknown;
  try {
    parsed = trimmed ? JSON.parse(trimmed) : null;
  } catch {
    throw new ManagementApiError(
      'Received non-JSON response from CLIProxyAPI management endpoint',
      502,
      endpoint,
      'invalid_response'
    );
  }
  if (!isRecord(parsed)) {
    throw new ManagementApiError(
      'CLIProxyAPI management config response was not a JSON object',
      502,
      endpoint,
      'invalid_response'
    );
  }
  return parsed;
}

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

function normalizePluginManagementRoutes(value: unknown): PluginManagementRoute[] {
  if (!Array.isArray(value)) return [];
  const out: PluginManagementRoute[] = [];
  for (const item of value) {
    if (isRecord(item)) {
      const path = asStr(item.path).trim();
      if (!path) continue;
      const method = (asStr(item.method).trim() || 'GET').toUpperCase();
      out.push({ method, path });
    } else if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        out.push({ method: parts[0].toUpperCase(), path: parts.slice(1).join(' ') });
      } else {
        out.push({ method: 'GET', path: trimmed });
      }
    }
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
    const rawGen = item.runtime_generation ?? item.generation ?? source.runtime_generation ?? source.generation;
    const runtimeGeneration =
      typeof rawGen === 'number' && Number.isFinite(rawGen) && rawGen > 0
        ? String(Math.trunc(rawGen))
        : typeof rawGen === 'string' && rawGen.trim()
        ? rawGen.trim()
        : undefined;
    const artifactSha256 = asStr(item.artifact_sha256).trim() || undefined;
    const runtimePriority =
      typeof item.runtime_priority === 'number' && Number.isFinite(item.runtime_priority)
        ? item.runtime_priority
        : undefined;
    const fused = typeof item.fused === 'boolean' ? item.fused : undefined;
    const managementRoutes = normalizePluginManagementRoutes(item.management_routes);
    plugins.push({
      id,
      path: asStr(item.path).trim(),
      configured: item.configured === true,
      registered: item.registered === true,
      enabled: item.enabled !== false,
      effectiveEnabled: item.effective_enabled === true,
      ...(runtimeGeneration ? { runtimeGeneration } : {}),
      ...(artifactSha256 ? { artifactSha256 } : {}),
      ...(runtimePriority !== undefined ? { runtimePriority } : {}),
      ...(fused !== undefined ? { fused } : {}),
      ...(managementRoutes && managementRoutes.length > 0 ? { managementRoutes } : {}),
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

export type ManagementErrorCode =
  | 'auth_failed'
  | 'invalid_response'
  | 'precondition_failed'
  | 'unsupported_operation'
  | 'bad_request'
  | 'not_found'
  | 'server_error'
  | 'http_error';

export class ManagementApiError extends Error {
  public readonly status: number;
  public readonly endpoint: string;
  public readonly code: ManagementErrorCode;

  constructor(message: string, status: number, endpoint: string, code?: ManagementErrorCode) {
    super(message);
    this.name = 'ManagementApiError';
    this.status = status;
    this.endpoint = endpoint;
    this.code =
      code ??
      (status === 401 || status === 403
        ? 'auth_failed'
        : status === 412
        ? 'precondition_failed'
        : status === 404
        ? 'not_found'
        : status === 501
        ? 'unsupported_operation'
        : status === 400
        ? 'bad_request'
        : status >= 500
        ? 'server_error'
        : 'http_error');
  }
}

export interface ConfigYamlWithMeta {
  yaml: string;
  etag: string | null;
  hasBom: boolean;
  lineEnding: '\r\n' | '\n';
  encoding: 'utf-8';
}

export interface ConfigJsonWithMeta {
  data: Record<string, unknown>;
  etag: string | null;
}

export interface RefreshCredentialsTarget {
  name?: string;
  authIndex?: string;
  all?: boolean;
}

export interface StartOAuthOptions {
  isWebUI?: boolean;
  projectId?: string;
  pluginId?: string;
}

export interface StartOAuthResponse {
  url?: string;
  state?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  device_code?: string;
  status?: string;
  error?: string;
}

/**
 * Version-aware CLIProxyAPI Management API Adapter.
 * Targets /v8/management as primary and falls back to /v0/management
 * strictly on absence signals (404/405) on pre-v8 servers.
 */
export class ManagementApiAdapter {
  private baseUrl: string;
  private managementKey: string;
  private readonly fetchImpl: typeof fetch;
  private detectedVersion: ApiVersion | null = null;
  private capabilities: ManagementCapabilities | null = null;
  private lastConfigEtag: string | null = null;
  private lastConfigYamlEtag: string | null = null;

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

  public getLastConfigEtag(): string | null {
    return this.lastConfigEtag;
  }

  public getLastConfigYamlEtag(): string | null {
    return this.lastConfigYamlEtag;
  }

  public isOperationSupported(op: ManagementOperation): boolean {
    if (this.detectedVersion === 'v8') return OPERATION_SUPPORT.v8[op];
    if (this.detectedVersion === 'v0') return OPERATION_SUPPORT.v0[op];
    return false;
  }

  public async detectCapabilities(): Promise<ManagementCapabilities> {
    const v8Res = await this.rawRequest('GET', '/v8/management/config');
    if (v8Res.ok) {
      await parseJsonConfigObject(v8Res, '/v8/management/config');
      const etag = v8Res.headers.get('etag');
      if (etag) this.lastConfigEtag = etag;
      this.detectedVersion = 'v8';
      this.capabilities = {
        apiVersion: 'v8',
        baseUrl: this.baseUrl,
        serverVersion: v8Res.headers.get('x-cpa-version') ?? v8Res.headers.get('x-server-version'),
        serverCommit: v8Res.headers.get('x-cpa-commit'),
        buildDate: v8Res.headers.get('x-cpa-build-date'),
        supportsPlugin: parsePluginSupportHeader(v8Res.headers, true),
        homeModeDetected: false,
        v0DeprecationWarning: false,
        supportedOperations: { ...OPERATION_SUPPORT.v8 },
      };
      return this.capabilities;
    }

    if (v8Res.status === 401 || v8Res.status === 403) {
      throw new ManagementApiError(
        'Management key authentication rejected',
        v8Res.status,
        '/v8/management/config',
        'auth_failed'
      );
    }

    if (v8Res.status >= 500) {
      throw new ManagementApiError(
        `CLIProxyAPI management server error (HTTP ${v8Res.status})`,
        v8Res.status,
        '/v8/management/config',
        'server_error'
      );
    }

    // Only fall back to legacy /v0/management on supported absence signals (404 / 405)
    if (v8Res.status !== 404 && v8Res.status !== 405) {
      throw new ManagementApiError(
        `Unexpected management API status (HTTP ${v8Res.status})`,
        v8Res.status,
        '/v8/management/config'
      );
    }

    const v0Res = await this.rawRequest('GET', '/v0/management/config');
    if (v0Res.ok) {
      await parseJsonConfigObject(v0Res, '/v0/management/config');
      const etag = v0Res.headers.get('etag');
      if (etag) this.lastConfigEtag = etag;
      this.detectedVersion = 'v0';
      this.capabilities = {
        apiVersion: 'v0',
        baseUrl: this.baseUrl,
        serverVersion: v0Res.headers.get('x-cpa-version') ?? v0Res.headers.get('x-server-version'),
        serverCommit: v0Res.headers.get('x-cpa-commit'),
        buildDate: v0Res.headers.get('x-cpa-build-date'),
        supportsPlugin: parsePluginSupportHeader(v0Res.headers, false),
        homeModeDetected: false,
        v0DeprecationWarning: true,
        supportedOperations: { ...OPERATION_SUPPORT.v0 },
      };
      return this.capabilities;
    }

    if (v0Res.status === 401 || v0Res.status === 403) {
      throw new ManagementApiError(
        'Management key authentication rejected on legacy /v0/management',
        v0Res.status,
        '/v0/management/config',
        'auth_failed'
      );
    }

    if (v0Res.status >= 500) {
      throw new ManagementApiError(
        `CLIProxyAPI legacy management server error (HTTP ${v0Res.status})`,
        v0Res.status,
        '/v0/management/config',
        'server_error'
      );
    }

    this.detectedVersion = 'unavailable';
    this.capabilities = {
      apiVersion: 'unavailable',
      baseUrl: this.baseUrl,
      serverVersion: null,
      serverCommit: null,
      buildDate: null,
      supportsPlugin: false,
      homeModeDetected: v8Res.status === 404 && v0Res.status === 404,
      v0DeprecationWarning: false,
      supportedOperations: {},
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
        '/v8/management/config',
        'not_found'
      );
    }
    return caps.apiVersion;
  }

  private async assertSupported(op: ManagementOperation, detail?: string): Promise<'v8' | 'v0'> {
    const ver = await this.ensureVersion();
    if (!OPERATION_SUPPORT[ver][op]) {
      throw new ManagementApiError(
        detail ?? `Operation "${op}" is not supported by CLIProxyAPI ${ver} management API`,
        501,
        `/${ver}/management`,
        'unsupported_operation'
      );
    }
    return ver;
  }

  private async rawRequest(
    method: string,
    fullPath: string,
    body?: unknown,
    contentType?: string,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
    if (this.managementKey) {
      headers.Authorization = `Bearer ${this.managementKey}`;
    }
    let payload: BodyInit | undefined;
    if (body !== undefined) {
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        payload = body;
      } else if (body instanceof Uint8Array || body instanceof ArrayBuffer || (typeof Blob !== 'undefined' && body instanceof Blob)) {
        if (contentType) headers['Content-Type'] = contentType;
        payload = body as BodyInit;
      } else {
        const ct = contentType ?? 'application/json';
        headers['Content-Type'] = ct;
        payload = ct === 'application/json' ? JSON.stringify(body) : String(body);
      }
    }
    return this.fetchImpl(`${this.baseUrl}${fullPath}`, {
      method,
      headers,
      body: payload,
      signal,
    });
  }

  private async jsonRequest<T>(
    method: string,
    v8Path: string,
    v0Path: string,
    body?: unknown,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>
  ): Promise<{ data: T; response: Response }> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? `/v8/management${v8Path}` : `/v0/management${v0Path}`;
    const res = await this.rawRequest(method, path, body, 'application/json', signal, extraHeaders);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    const text = await res.text();
    return { data: (text ? JSON.parse(text) : {}) as T, response: res };
  }

  // Configuration
  public async getConfigWithMeta(): Promise<ConfigJsonWithMeta> {
    const { data, response } = await this.jsonRequest<Record<string, unknown>>('GET', '/config', '/config');
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return { data, etag };
  }

  public async getConfig(): Promise<Record<string, unknown>> {
    const { data } = await this.getConfigWithMeta();
    return data;
  }

  public async patchConfig(
    patch: Record<string, unknown>,
    options?: { ifMatch?: string }
  ): Promise<Record<string, unknown>> {
    await this.assertSupported(
      'config.patch',
      'Partial PATCH /config is only supported on CLIProxyAPI v8 management servers; use versioned endpoints on v0'
    );
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest<Record<string, unknown>>(
      'PATCH',
      '/config',
      '/config',
      patch,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async putRoutingStrategy(strategy: string, options?: { ifMatch?: string }): Promise<unknown> {
    const ver = await this.assertSupported('routing.strategy');
    if (ver === 'v8') {
      return this.patchConfig({ routing: { strategy } }, options);
    }
    const { data } = await this.jsonRequest('PUT', '/config', '/routing/strategy', { value: strategy });
    return data;
  }

  public async putApiKeysFamily(
    family: string,
    groups: unknown[],
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    const ver = await this.assertSupported('config.apiKeysFamily');
    const enc = encodeURIComponent(family);
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    if (ver === 'v8') {
      const { data, response } = await this.jsonRequest(
        'PUT',
        `/config/api-keys/${enc}`,
        `/config/api-keys/${enc}`,
        groups,
        undefined,
        ifMatch ? { 'If-Match': ifMatch } : undefined
      );
      const etag = response.headers.get('etag');
      if (etag) this.lastConfigEtag = etag;
      return data;
    }
    const v0Path = V0_FAMILY_ENDPOINTS[family.toLowerCase()];
    if (!v0Path) {
      throw new ManagementApiError(
        `Provider family "${family}" is not supported on legacy /v0/management`,
        501,
        `/v0/management/${enc}`,
        'unsupported_operation'
      );
    }
    const { data } = await this.jsonRequest('PUT', `/config/api-keys/${enc}`, v0Path, groups);
    return data;
  }

  public async putAccessApiKeys(keys: string[], options?: { ifMatch?: string }): Promise<unknown> {
    const ver = await this.assertSupported('config.accessApiKeys');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      '/config/access/api-keys',
      '/api-keys',
      keys,
      undefined,
      ver === 'v8' && ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async putOAuthExcludedModels(
    map: Record<string, string[]>,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    const ver = await this.assertSupported('config.oauthExcluded');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      '/config/oauth/excluded-models',
      '/oauth-excluded-models',
      map,
      undefined,
      ver === 'v8' && ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async putOAuthModelAlias(
    map: Record<string, Array<{ name: string; alias: string; fork?: boolean }>>,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    const ver = await this.assertSupported('config.oauthModelAlias');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      '/config/oauth/model-alias',
      '/oauth-model-alias',
      map,
      undefined,
      ver === 'v8' && ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async getConfigPath(configPath: string): Promise<{ value: unknown; etag: string | null }> {
    await this.assertSupported('config.path');
    const clean = configPath.replace(/^\/+/, '');
    const { data, response } = await this.jsonRequest<unknown>('GET', `/config/${clean}`, `/config/${clean}`);
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return { value: data, etag };
  }

  public async putConfigPath(
    configPath: string,
    value: unknown,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    await this.assertSupported('config.path');
    const clean = configPath.replace(/^\/+/, '');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      `/config/${clean}`,
      `/config/${clean}`,
      value,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async patchConfigPath(
    configPath: string,
    value: unknown,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    await this.assertSupported('config.path');
    const clean = configPath.replace(/^\/+/, '');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PATCH',
      `/config/${clean}`,
      `/config/${clean}`,
      value,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async deleteConfigPath(
    configPath: string,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    await this.assertSupported('config.path');
    const clean = configPath.replace(/^\/+/, '');
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'DELETE',
      `/config/${clean}`,
      `/config/${clean}`,
      undefined,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async getConfigYamlWithMeta(): Promise<ConfigYamlWithMeta> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? '/v8/management/config.yaml' : '/v0/management/config.yaml';
    const res = await this.rawRequest('GET', path);
    if (!res.ok) throw new ManagementApiError(`HTTP ${res.status}`, res.status, path);
    const etag = res.headers.get('etag');
    if (etag) this.lastConfigYamlEtag = etag;

    let rawBytes: Uint8Array;
    if (typeof res.arrayBuffer === 'function') {
      rawBytes = new Uint8Array(await res.arrayBuffer());
    } else {
      const txt = await res.text();
      rawBytes = new TextEncoder().encode(txt);
    }

    // Reject UTF-16/UTF-32 BOM or NUL-containing binary payloads cleanly
    if (
      (rawBytes.length >= 2 &&
        ((rawBytes[0] === 0xff && rawBytes[1] === 0xfe) ||
          (rawBytes[0] === 0xfe && rawBytes[1] === 0xff))) ||
      rawBytes.includes(0)
    ) {
      throw new ManagementApiError(
        'Unsupported config.yaml encoding (expected UTF-8 text; detected UTF-16 or binary bytes)',
        422,
        path,
        'invalid_response'
      );
    }

    const hasBom =
      rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
    let yaml: string;
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      yaml = decoder.decode(hasBom ? rawBytes.subarray(3) : rawBytes);
    } catch {
      throw new ManagementApiError(
        'config.yaml contains invalid UTF-8 byte sequences and cannot be safely edited as text',
        422,
        path,
        'invalid_response'
      );
    }

    const lineEnding: '\r\n' | '\n' = yaml.includes('\r\n') ? '\r\n' : '\n';
    return { yaml, etag, hasBom, lineEnding, encoding: 'utf-8' };
  }

  public async getConfigYaml(): Promise<string> {
    const meta = await this.getConfigYamlWithMeta();
    return meta.yaml;
  }

  public async putConfigYaml(
    yaml: string,
    options?: string | { ifMatch?: string | null; hasBom?: boolean; lineEnding?: '\r\n' | '\n' }
  ): Promise<{ etag: string | null }> {
    const ver = await this.ensureVersion();
    const path = ver === 'v8' ? '/v8/management/config.yaml' : '/v0/management/config.yaml';
    const opts = typeof options === 'string' ? { ifMatch: options } : (options ?? {});
    const ifMatch = opts.ifMatch !== undefined ? opts.ifMatch : this.lastConfigYamlEtag;

    let normalized = yaml;
    if (opts.lineEnding === '\r\n') {
      normalized = normalized.replace(/\r?\n/g, '\r\n');
    }
    const textToSend = opts.hasBom && !normalized.startsWith('\uFEFF') ? `\uFEFF${normalized}` : normalized;

    const extraHeaders: Record<string, string> = {};
    if (ifMatch) {
      extraHeaders['If-Match'] = ifMatch;
    }

    const res = await this.rawRequest(
      'PUT',
      path,
      textToSend,
      'application/yaml; charset=utf-8',
      undefined,
      extraHeaders
    );
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new ManagementApiError(
        msg || (res.status === 412 ? 'Configuration changed on server (HTTP 412 Precondition Failed)' : `HTTP ${res.status}`),
        res.status,
        path
      );
    }
    const nextEtag = res.headers.get('etag');
    if (nextEtag) this.lastConfigYamlEtag = nextEtag;
    return { etag: nextEtag };
  }

  // Credentials & OAuth
  public async listCredentials(): Promise<{ files?: Array<Record<string, unknown>> }> {
    const { data } = await this.jsonRequest<{ files?: Array<Record<string, unknown>> }>(
      'GET',
      '/credentials',
      '/auth-files'
    );
    return data;
  }

  public async uploadCredential(fileName: string, content: string | Blob): Promise<Record<string, unknown>> {
    const ver = await this.assertSupported('credentials.upload');
    const path = ver === 'v8' ? '/v8/management/credentials' : '/v0/management/auth-files';
    const form = new FormData();
    const blob = typeof content === 'string' ? new Blob([content], { type: 'application/json' }) : content;
    form.append('file', blob, fileName);
    const res = await this.rawRequest('POST', path, form);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as Record<string, unknown>) : { ok: true };
  }

  public async deleteCredential(name: string, authIndex?: string): Promise<unknown> {
    const ver = await this.assertSupported('credentials.delete');
    const qs = new URLSearchParams({ name });
    if (authIndex) qs.set('auth_index', authIndex);
    const { data } = await this.jsonRequest(
      'DELETE',
      `/credentials?${qs.toString()}`,
      `/auth-files?${qs.toString()}`
    );
    return data;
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

  public async getCredentialModels(name: string): Promise<{ models?: Array<{ id?: string; display_name?: string; owned_by?: string }> }> {
    const encoded = encodeURIComponent(name);
    const { data } = await this.jsonRequest<{ models?: Array<{ id?: string; display_name?: string; owned_by?: string }> }>(
      'GET',
      `/credentials/models?name=${encoded}`,
      `/auth-files/models?name=${encoded}`
    );
    return data;
  }

  public async getChannelModels(channel: string): Promise<{ models?: Array<{ id?: string; display_name?: string }> }> {
    const encoded = encodeURIComponent(channel);
    const { data } = await this.jsonRequest<{ models?: Array<{ id?: string; display_name?: string }> }>(
      'GET',
      `/routing/model-definitions/${encoded}`,
      `/model-definitions/${encoded}`
    );
    return data;
  }

  public async clearSessionAffinity(): Promise<unknown> {
    await this.assertSupported('routing.sessionAffinityClear');
    const { data } = await this.jsonRequest('DELETE', '/routing/session-affinity', '/routing/session-affinity');
    return data;
  }

  public async patchCredentialStatus(
    name: string,
    disabled: boolean,
    authIndex?: string
  ): Promise<unknown> {
    const payload: Record<string, unknown> = { name, disabled };
    if (authIndex) payload.auth_index = authIndex;
    const { data } = await this.jsonRequest('PATCH', '/credentials/status', '/auth-files/status', payload);
    return data;
  }

  public async patchCredentialFields(
    name: string,
    fields: Record<string, unknown>,
    authIndex?: string
  ): Promise<unknown> {
    const payload: Record<string, unknown> = { name, ...fields };
    if (authIndex) payload.auth_index = authIndex;
    const { data } = await this.jsonRequest('PATCH', '/credentials/fields', '/auth-files/fields', payload);
    return data;
  }

  public async refreshCredentials(target?: RefreshCredentialsTarget): Promise<Record<string, unknown>> {
    if (!target || (!target.all && !target.name?.trim())) {
      throw new ManagementApiError(
        'Credential refresh requires an explicit credential name or { all: true }',
        400,
        '/v8/management/credentials/refresh',
        'bad_request'
      );
    }
    const payload: Record<string, unknown> = target.all
      ? { all: true }
      : {
          name: target.name!.trim(),
          ...(target.authIndex ? { auth_index: target.authIndex } : {}),
        };
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'POST',
      '/credentials/refresh',
      '/auth-files/refresh',
      payload
    );
    return data;
  }

  public async verifyCredential(name: string, authIndex?: string): Promise<Record<string, unknown>> {
    await this.assertSupported(
      'credentials.verify',
      'Credential verification is not supported on legacy /v0/management servers (never implicitly triggers refresh)'
    );
    const payload: Record<string, unknown> = { name };
    if (authIndex) payload.auth_index = authIndex;
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'POST',
      '/credentials/verify',
      '/credentials/verify',
      payload
    );
    return data;
  }

  public async triggerCredentialRecovery(name: string, authIndex?: string): Promise<Record<string, unknown>> {
    await this.assertSupported('credentials.recovery');
    const payload: Record<string, unknown> = { name };
    if (authIndex) payload.auth_index = authIndex;
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'POST',
      '/credentials/recovery',
      '/credentials/recovery',
      payload
    );
    return data;
  }

  public async startOAuth(
    provider: string,
    options?: StartOAuthOptions
  ): Promise<StartOAuthResponse> {
    const normProvider = provider.trim().toLowerCase();
    if (!normProvider) {
      throw new ManagementApiError('OAuth provider is required', 400, '/v8/management/oauth/auth-url', 'bad_request');
    }
    const ver = await this.ensureVersion();
    const v8Provider = normalizeV8OAuthProvider(normProvider);
    const isWebUI = options?.isWebUI ?? (ver === 'v8' ? V8_WEBUI_OAUTH_PROVIDERS.has(v8Provider) : true);
    const qs = new URLSearchParams();
    if (isWebUI) qs.set('is_webui', 'true');
    if (options?.projectId?.trim()) qs.set('project_id', options.projectId.trim());
    if (options?.pluginId?.trim()) qs.set('plugin_id', options.pluginId.trim());

    if (ver === 'v8') {
      qs.set('provider', v8Provider);
      const { data } = await this.jsonRequest<StartOAuthResponse>(
        'GET',
        `/oauth/auth-url?${qs.toString()}`,
        `/oauth/auth-url?${qs.toString()}`
      );
      return data;
    }

    const v0Base = V0_OAUTH_ENDPOINTS[normProvider];
    if (!v0Base) {
      throw new ManagementApiError(
        `OAuth onboarding for provider "${normProvider}" is not supported on legacy /v0/management`,
        501,
        `/v0/management/${encodeURIComponent(normProvider)}`,
        'unsupported_operation'
      );
    }
    const v0Query = qs.toString();
    const v0Path = v0Query ? `${v0Base}?${v0Query}` : v0Base;
    const { data } = await this.jsonRequest<StartOAuthResponse>('GET', v0Path, v0Path);
    return data;
  }

  public async getOAuthStatus(state: string): Promise<{ status: string; error?: string; name?: string }> {
    const { data } = await this.jsonRequest<{ status: string; error?: string; name?: string }>(
      'GET',
      `/oauth/status?state=${encodeURIComponent(state)}`,
      `/get-auth-status?state=${encodeURIComponent(state)}`
    );
    return data;
  }

  public async submitOAuthCallback(payload: {
    provider: string;
    redirect_url?: string;
    code?: string;
    state?: string;
  }): Promise<Record<string, unknown>> {
    const ver = await this.ensureVersion();
    const body =
      ver === 'v8'
        ? { ...payload, provider: normalizeV8OAuthProvider(payload.provider) }
        : payload;
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'POST',
      '/oauth/callback',
      '/oauth-callback',
      body
    );
    return data;
  }

  public async cancelOAuthSession(state: string): Promise<unknown> {
    await this.assertSupported('oauth.cancel');
    const { data } = await this.jsonRequest(
      'DELETE',
      `/oauth/session?state=${encodeURIComponent(state)}`,
      `/oauth/session?state=${encodeURIComponent(state)}`
    );
    return data;
  }

  public async importVertexCredential(
    file: Blob | File,
    fileName: string,
    location?: string
  ): Promise<Record<string, unknown>> {
    const ver = await this.assertSupported('oauth.import');
    const path = ver === 'v8' ? '/v8/management/oauth/import?provider=vertex' : '/v0/management/vertex/import';
    const form = new FormData();
    form.append('file', file, fileName);
    if (location?.trim()) form.append('location', location.trim());
    const res = await this.rawRequest('POST', path, form);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as Record<string, unknown>) : { ok: true };
  }

  public async bindSiwc(payload: { name?: string; auth_index?: string; provider?: string }): Promise<StartOAuthResponse> {
    await this.assertSupported('oauth.siwc');
    const { data } = await this.jsonRequest<StartOAuthResponse>(
      'POST',
      '/oauth/siwc/bind',
      '/oauth/siwc/bind',
      payload
    );
    return data;
  }

  public async getSiwcStatus(state: string): Promise<{ status: string; error?: string; name?: string }> {
    await this.assertSupported('oauth.siwc');
    const { data } = await this.jsonRequest<{ status: string; error?: string; name?: string }>(
      'GET',
      `/oauth/siwc/status?state=${encodeURIComponent(state)}`,
      `/oauth/siwc/status?state=${encodeURIComponent(state)}`
    );
    return data;
  }

  // Routing & Models
  public async resetCooldown(payload: Record<string, unknown> = {}): Promise<unknown> {
    const { data } = await this.jsonRequest('POST', '/routing/cooldown/reset', '/reset-quota', payload);
    return data;
  }

  public async refreshModels(): Promise<Record<string, unknown>> {
    await this.assertSupported('models.refresh');
    const { data } = await this.jsonRequest<Record<string, unknown>>('POST', '/models/refresh', '/models/refresh');
    return data;
  }

  /**
   * Lists models from the inference endpoint (/v1/models) using an explicit
   * client API key — NEVER sends the management secret key!
   */
  public async listInferenceModels(
    inferenceBaseUrl: string,
    clientApiKey?: string,
    signal?: AbortSignal
  ): Promise<{ data?: Array<{ id: string; owned_by?: string; object?: string }> }> {
    const clean = inferenceBaseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (clientApiKey?.trim()) {
      headers.Authorization = `Bearer ${clientApiKey.trim()}`;
    }
    const res = await this.fetchImpl(`${clean}/v1/models`, {
      method: 'GET',
      headers,
      signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, `${clean}/v1/models`);
    }
    return (await res.json()) as { data?: Array<{ id: string; owned_by?: string; object?: string }> };
  }

  // Plugins
  public async listPlugins(): Promise<{
    plugins_enabled?: boolean;
    plugins_dir?: string;
    plugins?: Array<Record<string, unknown>>;
  }> {
    const { data } = await this.jsonRequest<{
      plugins_enabled?: boolean;
      plugins_dir?: string;
      plugins?: Array<Record<string, unknown>>;
    }>('GET', '/plugins', '/plugins');
    return data;
  }

  public async listPluginsNormalized(): Promise<PluginListResponse> {
    const raw = await this.listPlugins();
    return normalizePluginListResponse(raw);
  }

  public async getPluginConfig(id: string): Promise<Record<string, unknown>> {
    const enc = encodeURIComponent(id);
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'GET',
      `/config/plugins/configs/${enc}`,
      `/config/plugins/configs/${enc}`
    );
    return data;
  }

  public async putPluginConfig(
    id: string,
    value: Record<string, unknown>,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    const enc = encodeURIComponent(id);
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      `/config/plugins/configs/${enc}`,
      `/config/plugins/configs/${enc}`,
      value,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async updatePluginEnabled(
    id: string,
    enabled: boolean,
    options?: { ifMatch?: string }
  ): Promise<unknown> {
    const enc = encodeURIComponent(id);
    const ifMatch = options?.ifMatch ?? this.lastConfigEtag ?? undefined;
    const { data, response } = await this.jsonRequest(
      'PUT',
      `/config/plugins/configs/${enc}/enabled`,
      `/config/plugins/configs/${enc}/enabled`,
      enabled,
      undefined,
      ifMatch ? { 'If-Match': ifMatch } : undefined
    );
    const etag = response.headers.get('etag');
    if (etag) this.lastConfigEtag = etag;
    return data;
  }

  public async deletePlugin(id: string): Promise<Record<string, unknown>> {
    const enc = encodeURIComponent(id);
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'DELETE',
      `/plugins/${enc}`,
      `/plugins/${enc}`
    );
    return data;
  }

  public async listPluginStore(): Promise<{
    sources?: Array<{ id?: string; name?: string; url?: string; status?: string; error?: string }>;
    plugins?: Array<Record<string, unknown>>;
  }> {
    const { data } = await this.jsonRequest<{
      sources?: Array<{ id?: string; name?: string; url?: string; status?: string; error?: string }>;
      plugins?: Array<Record<string, unknown>>;
    }>('GET', '/plugins/store', '/plugin-store');
    return data;
  }

  public async installPluginFromStore(
    pluginId: string,
    options?: { source?: string; version?: string }
  ): Promise<unknown> {
    const enc = encodeURIComponent(pluginId);
    const payload: Record<string, unknown> = {};
    if (options?.source) payload.source = options.source;
    if (options?.version) payload.version = options.version;
    const body = Object.keys(payload).length > 0 ? payload : undefined;
    const { data } = await this.jsonRequest(
      'POST',
      `/plugins/store/${enc}/install`,
      `/plugin-store/${enc}/install`,
      body
    );
    return data;
  }

  public async getPluginHealth(
    pluginId: string,
    options?: { managementRoute?: string; generation?: string }
  ): Promise<Record<string, unknown>> {
    const ver = await this.ensureVersion();
    const enc = encodeURIComponent(pluginId);
    const extraHeaders: Record<string, string> = {};
    if (options?.generation) {
      extraHeaders['X-CPA-Plugin-Generation'] = options.generation;
    }

    if (ver === 'v8') {
      const primaryPath = options?.managementRoute
        ? `/v8/management/${options.managementRoute.replace(/^\/+/, '')}`
        : `/v8/management/plugins/${enc}/health`;
      const res = await this.rawRequest('GET', primaryPath, undefined, 'application/json', undefined, extraHeaders);
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      // Never swallow auth failures (401/403) or server errors into legacy fallback
      if (res.status !== 404 && res.status !== 405) {
        const txt = await res.text().catch(() => '');
        throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, primaryPath);
      }
    }

    const legacyPath = `/v0/management/${enc}/health`;
    const legacyRes = await this.rawRequest('GET', legacyPath, undefined, 'application/json', undefined, extraHeaders);
    if (!legacyRes.ok) {
      const txt = await legacyRes.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${legacyRes.status}`, legacyRes.status, legacyPath);
    }
    return (await legacyRes.json()) as Record<string, unknown>;
  }

  public async getPluginRoute<T = Record<string, unknown>>(
    pluginId: string,
    subpath: string,
    options?: { generation?: string; signal?: AbortSignal }
  ): Promise<T> {
    const ver = await this.ensureVersion();
    const enc = encodeURIComponent(pluginId.trim());
    const cleanSub = subpath.replace(/^\/+/, '');
    const extraHeaders: Record<string, string> = {};
    if (options?.generation?.trim()) {
      extraHeaders['X-CPA-Plugin-Generation'] = options.generation.trim();
    }

    const path =
      ver === 'v8'
        ? `/v8/management/plugin-routes/${enc}/${cleanSub}`
        : `/v0/management/${cleanSub}`;
    const res = await this.rawRequest(
      'GET',
      path,
      undefined,
      'application/json',
      options?.signal,
      extraHeaders
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    const text = await res.text();
    return (text.trim() ? JSON.parse(text) : {}) as T;
  }

  // Observability & Logs
  public async getApiKeyUsage(): Promise<Record<string, unknown>> {
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'GET',
      '/observability/usage/api-keys',
      '/usage'
    );
    return data;
  }

  public async getInFlightRequests(): Promise<Record<string, unknown>> {
    await this.assertSupported(
      'observability.inFlight',
      'Live in-flight request tracking is only supported on CLIProxyAPI v8 (/observability/requests/in-flight)'
    );
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'GET',
      '/observability/requests/in-flight',
      '/observability/requests/in-flight'
    );
    return data;
  }

  public async getLogs(after?: number): Promise<{
    lines?: string[];
    'line-count'?: number;
    'latest-timestamp'?: number;
    latest_timestamp?: number;
    disabled?: boolean;
  }> {
    const q = after != null && after > 0 ? `?after=${after}` : '';
    const { data } = await this.jsonRequest<{
      lines?: string[];
      'line-count'?: number;
      'latest-timestamp'?: number;
      latest_timestamp?: number;
      disabled?: boolean;
    }>('GET', `/observability/logs${q}`, `/logs${q}`);
    return data;
  }

  public async clearLogs(): Promise<unknown> {
    const { data } = await this.jsonRequest('DELETE', '/observability/logs', '/logs');
    return data;
  }

  public async listErrorLogs(): Promise<{ files?: Array<{ name: string; size?: number; modified?: number }> }> {
    const { data } = await this.jsonRequest<{ files?: Array<{ name: string; size?: number; modified?: number }> }>(
      'GET',
      '/observability/logs/errors',
      '/request-error-logs'
    );
    return data;
  }

  public async getErrorLog(name: string): Promise<string> {
    const ver = await this.ensureVersion();
    const enc = encodeURIComponent(name);
    const path =
      ver === 'v8'
        ? `/v8/management/observability/logs/errors/${enc}`
        : `/v0/management/request-error-logs/${enc}`;
    const res = await this.rawRequest('GET', path);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    return res.text();
  }

  public async getRequestLog(requestId: string): Promise<string> {
    const ver = await this.ensureVersion();
    const enc = encodeURIComponent(requestId);
    const path =
      ver === 'v8'
        ? `/v8/management/observability/logs/requests/${enc}`
        : `/v0/management/request-log-by-id/${enc}`;
    const res = await this.rawRequest('GET', path);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ManagementApiError(txt || `HTTP ${res.status}`, res.status, path);
    }
    return res.text();
  }

  public async getServerId(): Promise<{ server_id?: string; 'server-id'?: string }> {
    const { data } = await this.jsonRequest<Record<string, unknown>>('GET', '/server/server-id', '/server-id');
    const id = asStr(data['server-id'] ?? data['server_id']).trim() || undefined;
    return {
      ...(id ? { server_id: id, 'server-id': id } : {}),
    };
  }

  public async getLatestVersion(): Promise<{ latest_version?: string; 'latest-version'?: string }> {
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'GET',
      '/server/latest-version',
      '/latest-version'
    );
    const ver = asStr(data['latest-version'] ?? data['latest_version']).trim() || undefined;
    return {
      ...(ver ? { latest_version: ver, 'latest-version': ver } : {}),
    };
  }

  public async proxyApiCall(
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const { data } = await this.jsonRequest<Record<string, unknown>>(
      'POST',
      '/requests/api-call',
      '/api-call',
      payload,
      signal
    );
    return data;
  }
}
