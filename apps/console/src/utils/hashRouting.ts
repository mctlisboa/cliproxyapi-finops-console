import type { ConsoleRoute } from '../state/consoleStore';

export type PluginViewTab = 'installed' | 'store';

export interface ParsedHashRoute {
  route: ConsoleRoute;
  subscriptionId?: string;
  harnessId?: string;
  pluginId?: string;
  pluginMenuIndex?: number;
  pluginView?: PluginViewTab;
  requestId?: string;
  rawHash: string;
}

const SIMPLE_HASH_MAP: Record<string, ConsoleRoute> = {
  '': 'overview',
  overview: 'overview',
  dashboard: 'overview',
  live: 'live',
  quota: 'quota',
  quotas: 'quota',
  routing: 'routing',
  providers: 'providers',
  'ai-providers': 'providers',
  'quick-start': 'quick-start',
  subscriptions: 'subscriptions',
  harnesses: 'harnesses',
  financial: 'financial',
  tokens: 'tokens',
  models: 'models',
  requests: 'requests',
  credentials: 'credentials',
  'auth-files': 'credentials',
  'oauth-excluded': 'oauth-excluded',
  'oauth-model-alias': 'oauth-model-alias',
  oauth: 'oauth',
  'api-keys': 'api-keys',
  plugins: 'plugins',
  'plugin-store': 'plugins',
  pricing: 'pricing',
  config: 'config',
  logs: 'logs',
  settings: 'settings',
  system: 'system',
};

/**
 * Parses a URL hash such as `#/routing`, `#/quota`, `#/quick-start`, `#/oauth`,
 * `#/api-keys`, `#/auth-files/oauth-excluded`, `#/auth-files/oauth-model-alias`,
 * `#/plugin-store`, `#/plugins?view=store`, `#/system`, `#/subscriptions/sub-1`,
 * or `#/plugin-pages/my-plugin/0` into a normalized ConsoleRoute + optional params.
 * Returns null when the hash is empty or unrecognized.
 */
export function parseHashRoute(hash: string): ParsedHashRoute | null {
  if (!hash) return null;
  const trimmed = hash.trim();
  if (!trimmed || trimmed === '#' || trimmed === '#/') return null;

  const withoutHash = trimmed.replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = withoutHash.split('?');
  const cleaned = pathPart.replace(/\/+$/, '');
  if (!cleaned) return null;

  const query = new URLSearchParams(queryPart);
  const parts = cleaned.split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const head = parts[0].toLowerCase();
  const second = (parts[1] ?? '').toLowerCase();

  if (head === 'auth-files' || head === 'credentials') {
    if (second === 'oauth-excluded') {
      return { route: 'oauth-excluded', rawHash: trimmed };
    }
    if (second === 'oauth-model-alias') {
      return { route: 'oauth-model-alias', rawHash: trimmed };
    }
  }

  if (head === 'subscriptions' && parts[1]) {
    return {
      route: 'subscription-detail',
      subscriptionId: parts[1],
      rawHash: trimmed,
    };
  }
  if (head === 'harnesses' && parts[1]) {
    return {
      route: 'harness-detail',
      harnessId: parts[1],
      rawHash: trimmed,
    };
  }
  if (head === 'plugin-store') {
    return {
      route: 'plugins',
      pluginView: 'store',
      rawHash: trimmed,
    };
  }
  if (head === 'plugins' && !parts[1]) {
    const viewParam = query.get('view')?.toLowerCase();
    return {
      route: 'plugins',
      pluginView: viewParam === 'store' ? 'store' : 'installed',
      rawHash: trimmed,
    };
  }
  if ((head === 'plugin-pages' || head === 'plugins') && parts[1]) {
    const menuIdx = parts[2] !== undefined ? Number(parts[2]) : undefined;
    return {
      route: 'plugins',
      pluginId: parts[1],
      pluginMenuIndex: Number.isInteger(menuIdx) && (menuIdx ?? -1) >= 0 ? menuIdx : undefined,
      pluginView: 'installed',
      rawHash: trimmed,
    };
  }
  if (head === 'logs') {
    const reqId = query.get('request_id') ?? (parts[1] || undefined);
    return {
      route: 'logs',
      ...(reqId ? { requestId: reqId } : {}),
      rawHash: trimmed,
    };
  }

  const mapped = SIMPLE_HASH_MAP[head];
  if (!mapped) return null;
  return { route: mapped, rawHash: trimmed };
}

export function routeToHash(
  route: ConsoleRoute,
  params?: {
    subscriptionId?: string | null;
    harnessId?: string | null;
    pluginId?: string | null;
    pluginMenuIndex?: number | null;
    pluginView?: PluginViewTab | null;
    requestId?: string | null;
  }
): string {
  switch (route) {
    case 'subscription-detail':
      return params?.subscriptionId
        ? `#/subscriptions/${encodeURIComponent(params.subscriptionId)}`
        : '#/subscriptions';
    case 'harness-detail':
      return params?.harnessId
        ? `#/harnesses/${encodeURIComponent(params.harnessId)}`
        : '#/harnesses';
    case 'oauth-excluded':
      return '#/auth-files/oauth-excluded';
    case 'oauth-model-alias':
      return '#/auth-files/oauth-model-alias';
    case 'plugins':
      if (params?.pluginId && params.pluginMenuIndex != null) {
        return `#/plugin-pages/${encodeURIComponent(params.pluginId)}/${params.pluginMenuIndex}`;
      }
      if (params?.pluginView === 'store') {
        return '#/plugin-store';
      }
      return '#/plugins';
    case 'logs':
      if (params?.requestId) {
        return `#/logs?request_id=${encodeURIComponent(params.requestId)}`;
      }
      return '#/logs';
    default:
      return `#/${route}`;
  }
}
