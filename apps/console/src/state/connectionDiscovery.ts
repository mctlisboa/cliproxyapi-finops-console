import {
  AnalyticsClient,
  ManagementApiAdapter,
  ManagementApiError,
} from '@cliproxy-finops/api-client';
import type {
  AnalyticsHealthResponse,
  ManagementCapabilities,
} from '@cliproxy-finops/analytics-contracts';

export type AccessMode = 'full' | 'management_only' | 'analytics_only' | 'demo';

export type DiscoverySource =
  | 'deployment_config'
  | 'saved_server'
  | 'management_panel'
  | 'same_origin'
  | 'localhost_default';

export interface DeploymentConsoleConfig {
  proxyBaseUrl?: string;
  analyticsBaseUrl?: string;
  serverName?: string;
}

declare global {
  interface Window {
    __CLIPROXY_CONSOLE_CONFIG__?: DeploymentConsoleConfig;
  }
}

export interface StoredConnectionConfig {
  proxyBaseUrl: string;
  proxyMgmtKey: string;
  analyticsBaseUrl: string;
  analyticsToken: string;
  serverName: string;
}

export interface DiscoveredConnection {
  conn: StoredConnectionConfig;
  source: DiscoverySource;
  isReturningServer: boolean;
  hasConfiguredServer: boolean;
  queryOverrideDetected: boolean;
}

export type ProxyProbeStatus =
  | 'connected'
  | 'auth_failed'
  | 'disabled'
  | 'unreachable'
  | 'timeout'
  | 'not_configured';

export interface ProxyProbeResult {
  status: ProxyProbeStatus;
  shortLabel: string;
  userMessage: string;
  technicalDetail: string;
  capabilities: ManagementCapabilities | null;
}

export type AnalyticsProbeStatus =
  | 'connected'
  | 'auth_failed'
  | 'unavailable'
  | 'timeout'
  | 'not_configured';

export interface AnalyticsProbeResult {
  status: AnalyticsProbeStatus;
  shortLabel: string;
  userMessage: string;
  technicalDetail: string;
  health: AnalyticsHealthResponse | null;
}

export function sanitizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const pathPart = u.pathname.replace(/\/+$/, '');
    return pathPart && pathPart !== '/' ? `${u.origin}${pathPart}` : u.origin;
  } catch {
    return null;
  }
}

export function validateServerUrl(raw: string, required = true): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return required ? 'Enter a server address.' : null;
  }
  const clean = sanitizeHttpUrl(trimmed);
  if (!clean) {
    return 'Enter a valid http:// or https:// address.';
  }
  return null;
}

export function formatFriendlyHost(rawUrl: string, customName?: string): string {
  const named = customName?.trim();
  if (named) return named;
  const clean = sanitizeHttpUrl(rawUrl);
  if (!clean) return rawUrl.trim() || 'Not configured';
  try {
    const u = new URL(clean);
    return u.host;
  } catch {
    return clean;
  }
}

export function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

/**
 * Resolves default server endpoints in strict priority order:
 *  1. Explicit deployment configuration (window.__CLIPROXY_CONSOLE_CONFIG__ or URL query params)
 *  2. Previously saved server connection (localStorage cpa_console_conn — URLs & friendly name only)
 *  3. Current origin when served through CLIProxyAPI's management.html
 *  4. Same-origin reverse proxy endpoints (non-localhost deployments)
 *  5. Localhost defaults ONLY for local installations
 */
export function discoverInitialConnection(): DiscoveredConnection {
  const win = typeof window !== 'undefined' ? window : null;
  const qs = win ? new URLSearchParams(win.location.search) : null;
  const deployCfg = win?.__CLIPROXY_CONSOLE_CONFIG__ ?? null;

  let saved: Partial<StoredConnectionConfig> = {};
  let hasSaved = false;
  if (win) {
    try {
      const raw = win.localStorage.getItem('cpa_console_conn');
      if (raw) {
        saved = JSON.parse(raw) as Partial<StoredConnectionConfig>;
        hasSaved = Boolean(sanitizeHttpUrl(saved.proxyBaseUrl));
      }
    } catch {
      saved = {};
    }
  }

  const deployProxy = sanitizeHttpUrl(deployCfg?.proxyBaseUrl);
  const deployAnalytics = sanitizeHttpUrl(deployCfg?.analyticsBaseUrl);
  const qsProxy = sanitizeHttpUrl(qs?.get('proxy'));
  const qsAnalytics = sanitizeHttpUrl(qs?.get('analytics'));
  const savedProxy = sanitizeHttpUrl(saved.proxyBaseUrl);
  const savedAnalytics = sanitizeHttpUrl(saved.analyticsBaseUrl);

  const isMgmtPanel = Boolean(win && win.location.pathname.includes('management'));
  const isLocalDev = Boolean(win && isLocalHostname(win.location.hostname));
  const currentOrigin = win ? win.location.origin : 'http://127.0.0.1:8317';

  let resolvedProxy: string;
  let resolvedAnalytics: string;
  let source: DiscoverySource;

  if (qsProxy || deployProxy) {
    resolvedProxy = qsProxy ?? deployProxy!;
    resolvedAnalytics =
      qsAnalytics ?? deployAnalytics ?? savedAnalytics ?? (isLocalDev ? 'http://127.0.0.1:8319' : currentOrigin);
    source = 'deployment_config';
  } else if (savedProxy) {
    resolvedProxy = savedProxy;
    resolvedAnalytics =
      qsAnalytics ?? deployAnalytics ?? savedAnalytics ?? (isLocalDev ? 'http://127.0.0.1:8319' : currentOrigin);
    source = 'saved_server';
  } else if (isMgmtPanel) {
    resolvedProxy = currentOrigin;
    resolvedAnalytics = qsAnalytics ?? deployAnalytics ?? (isLocalDev ? 'http://127.0.0.1:8319' : currentOrigin);
    source = 'management_panel';
  } else if (!isLocalDev && win) {
    resolvedProxy = currentOrigin;
    resolvedAnalytics = qsAnalytics ?? deployAnalytics ?? currentOrigin;
    source = 'same_origin';
  } else {
    resolvedProxy = 'http://127.0.0.1:8317';
    resolvedAnalytics = qsAnalytics ?? deployAnalytics ?? 'http://127.0.0.1:8319';
    source = 'localhost_default';
  }

  // SECURITY: Clear session tokens if query params point to a different origin than the saved server
  const proxyUrlChanged = Boolean(qsProxy && (!savedProxy || qsProxy !== savedProxy));
  const analyticsUrlChanged = Boolean(qsAnalytics && (!savedAnalytics || qsAnalytics !== savedAnalytics));

  let sessionKey = win ? win.sessionStorage.getItem('cpa_mgmt_key') ?? '' : '';
  let sessionTok = win ? win.sessionStorage.getItem('cpa_analytics_tok') ?? '' : '';
  if (proxyUrlChanged) sessionKey = '';
  if (analyticsUrlChanged) sessionTok = '';

  const serverName =
    deployCfg?.serverName?.trim() ||
    saved.serverName?.trim() ||
    '';

  return {
    conn: {
      proxyBaseUrl: resolvedProxy,
      proxyMgmtKey: sessionKey,
      analyticsBaseUrl: resolvedAnalytics,
      analyticsToken: sessionTok,
      serverName,
    },
    source,
    isReturningServer: hasSaved,
    hasConfiguredServer: hasSaved || source === 'deployment_config' || source === 'management_panel' || source === 'same_origin',
    queryOverrideDetected: Boolean(qsProxy || qsAnalytics),
  };
}

function createTimeoutFetch(timeoutMs: number, externalSignal?: AbortSignal): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await globalThis.fetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      globalThis.clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError' || /abort|timed out/i.test(err.message);
}

export interface ProbeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function normalizeProbeOptions(options?: number | ProbeOptions): { timeoutMs: number; signal?: AbortSignal } {
  if (typeof options === 'number') {
    return { timeoutMs: options };
  }
  return {
    timeoutMs: options?.timeoutMs ?? 8000,
    signal: options?.signal,
  };
}

/**
 * Validates CLIProxyAPI connectivity & management key independently.
 * Never treats disabled/404 management routes as successful authentication!
 */
export async function probeProxyService(
  baseUrl: string,
  managementKey: string,
  options?: number | ProbeOptions
): Promise<ProxyProbeResult> {
  const { timeoutMs, signal } = normalizeProbeOptions(options);
  if (signal?.aborted) {
    throw new DOMException('Connection probe cancelled', 'AbortError');
  }
  const clean = sanitizeHttpUrl(baseUrl);
  if (!clean) {
    return {
      status: 'not_configured',
      shortLabel: 'Not configured',
      userMessage: 'Enter a valid server address to connect.',
      technicalDetail: 'Proxy base URL is empty or invalid.',
      capabilities: null,
    };
  }
  const host = formatFriendlyHost(clean);
  const adapter = new ManagementApiAdapter({
    baseUrl: clean,
    managementKey: managementKey.trim(),
    fetchImpl: createTimeoutFetch(timeoutMs, signal),
  });

  try {
    const caps = await adapter.detectCapabilities();
    if (signal?.aborted) {
      throw new DOMException('Connection probe cancelled', 'AbortError');
    }
    if (caps.apiVersion === 'v8' || caps.apiVersion === 'v0') {
      return {
        status: 'connected',
        shortLabel: 'Connected',
        userMessage: `Connected to ${host}.`,
        technicalDetail: `Authenticated on ${clean} (${caps.serverVersion ?? 'live server'}).`,
        capabilities: caps,
      };
    }
    if (caps.homeModeDetected) {
      return {
        status: 'disabled',
        shortLabel: 'Disabled',
        userMessage: `Management access is disabled on ${host}.`,
        technicalDetail: `Management routes returned HTTP 404 at ${clean}. Verify management access is enabled on the server.`,
        capabilities: caps,
      };
    }
    return {
      status: 'unreachable',
      shortLabel: 'Unavailable',
      userMessage: `Could not verify management access on ${host}.`,
      technicalDetail: `Server at ${clean} did not expose a reachable management endpoint.`,
      capabilities: caps,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw new DOMException('Connection probe cancelled', 'AbortError');
    }
    if (err instanceof ManagementApiError) {
      if (err.status === 401 || err.status === 403) {
        return {
          status: 'auth_failed',
          shortLabel: 'Invalid key',
          userMessage: 'Invalid management key. Check your key and try again.',
          technicalDetail: `Authentication rejected by ${host} (HTTP ${err.status}).`,
          capabilities: null,
        };
      }
      if (err.status === 404) {
        return {
          status: 'disabled',
          shortLabel: 'Disabled',
          userMessage: `Management access is disabled on ${host}.`,
          technicalDetail: `Endpoint not found on ${host} (HTTP 404).`,
          capabilities: null,
        };
      }
      if (err.code === 'invalid_response') {
        return {
          status: 'unreachable',
          shortLabel: 'Invalid response',
          userMessage: `Server at ${host} returned an HTML or non-JSON page instead of CLIProxyAPI management JSON.`,
          technicalDetail: err.message,
          capabilities: null,
        };
      }
      if (err.status >= 500) {
        return {
          status: 'unreachable',
          shortLabel: 'Server error',
          userMessage: `Server at ${host} is experiencing an error (HTTP ${err.status}).`,
          technicalDetail: `Server responded with HTTP ${err.status}: ${err.message}`,
          capabilities: null,
        };
      }
      return {
        status: 'unreachable',
        shortLabel: 'Error',
        userMessage: `Server at ${host} returned an unexpected error.`,
        technicalDetail: `Server responded with HTTP ${err.status}.`,
        capabilities: null,
      };
    }
    if (isAbortOrTimeoutError(err)) {
      return {
        status: 'timeout',
        shortLabel: 'Timed out',
        userMessage: `Connection to ${host} timed out. Check your network and try again.`,
        technicalDetail: `Request to ${clean} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        capabilities: null,
      };
    }
    return {
      status: 'unreachable',
      shortLabel: 'Unreachable',
      userMessage: `Cannot reach ${host}. Make sure the server is running and accessible.`,
      technicalDetail: `Network error connecting to ${clean} (connection refused, DNS, or CORS).`,
      capabilities: null,
    };
  }
}

/**
 * Validates Analytics Service connectivity & optional API token independently.
 */
export async function probeAnalyticsService(
  baseUrl: string,
  apiToken: string,
  options?: number | ProbeOptions
): Promise<AnalyticsProbeResult> {
  const { timeoutMs, signal } = normalizeProbeOptions(options);
  if (signal?.aborted) {
    throw new DOMException('Connection probe cancelled', 'AbortError');
  }
  const clean = sanitizeHttpUrl(baseUrl);
  if (!clean) {
    return {
      status: 'not_configured',
      shortLabel: 'Not configured',
      userMessage: 'Analytics service address is not configured.',
      technicalDetail: 'Analytics service URL is empty or invalid.',
      health: null,
    };
  }
  const host = formatFriendlyHost(clean);
  const client = new AnalyticsClient({
    baseUrl: clean,
    apiToken: apiToken.trim(),
    fetchImpl: createTimeoutFetch(timeoutMs, signal),
  });

  try {
    const status = await client.getStatus();
    if (signal?.aborted) {
      throw new DOMException('Connection probe cancelled', 'AbortError');
    }
    return {
      status: 'connected',
      shortLabel: 'Connected',
      userMessage: `Connected to analytics service at ${host}.`,
      technicalDetail: `Analytics service ready at ${clean} (${status.db_driver}, ${status.total_events} stored events).`,
      health: status,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw new DOMException('Connection probe cancelled', 'AbortError');
    }
    if (isAbortOrTimeoutError(err)) {
      return {
        status: 'timeout',
        shortLabel: 'Timed out',
        userMessage: `Analytics service at ${host} timed out.`,
        technicalDetail: `Status request to ${clean} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        health: null,
      };
    }
    const msg = err instanceof Error ? err.message : '';
    const statusMatch = /\((\d{3})\)/.exec(msg);
    const httpCode = statusMatch ? Number(statusMatch[1]) : 0;
    if (httpCode === 401 || httpCode === 403) {
      return {
        status: 'auth_failed',
        shortLabel: 'Invalid token',
        userMessage: 'Analytics token was rejected. Check your analytics API token.',
        technicalDetail: `Analytics authentication failed at ${host} (HTTP ${httpCode}).`,
        health: null,
      };
    }
    return {
      status: 'unavailable',
      shortLabel: 'Unavailable',
      userMessage: `Analytics service at ${host} is currently unavailable.`,
      technicalDetail: httpCode
        ? `Analytics service at ${clean} returned HTTP ${httpCode}.`
        : `Network error connecting to analytics service at ${clean}.`,
      health: null,
    };
  }
}
