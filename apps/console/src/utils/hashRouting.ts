import type { ConsoleRoute } from '../state/consoleStore';

export interface ParsedHashRoute {
  route: ConsoleRoute;
  subscriptionId?: string;
  harnessId?: string;
  pluginId?: string;
  pluginMenuIndex?: number;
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
  subscriptions: 'subscriptions',
  harnesses: 'harnesses',
  financial: 'financial',
  tokens: 'tokens',
  models: 'models',
  requests: 'requests',
  credentials: 'credentials',
  'auth-files': 'credentials',
  plugins: 'plugins',
  'plugin-store': 'plugins',
  pricing: 'pricing',
  config: 'config',
  logs: 'logs',
  settings: 'settings',
  system: 'settings',
};

/**
 * Parses a URL hash such as `#/routing`, `#/quota`, `#/subscriptions/sub-1`,
 * or `#/plugin-pages/my-plugin/0` into a normalized ConsoleRoute + optional params.
 * Returns null when the hash is empty or unrecognized.
 */
export function parseHashRoute(hash: string): ParsedHashRoute | null {
  if (!hash) return null;
  const trimmed = hash.trim();
  if (!trimmed || trimmed === '#' || trimmed === '#/') return null;

  const cleaned = trimmed.replace(/^#\/?/, '').split('?')[0].replace(/\/+$/, '');
  if (!cleaned) return null;

  const parts = cleaned.split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const head = parts[0].toLowerCase();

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
  if ((head === 'plugin-pages' || head === 'plugins') && parts[1]) {
    const menuIdx = parts[2] !== undefined ? Number(parts[2]) : undefined;
    return {
      route: 'plugins',
      pluginId: parts[1],
      pluginMenuIndex: Number.isInteger(menuIdx) && (menuIdx ?? -1) >= 0 ? menuIdx : undefined,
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
    case 'plugins':
      if (params?.pluginId && params.pluginMenuIndex != null) {
        return `#/plugin-pages/${encodeURIComponent(params.pluginId)}/${params.pluginMenuIndex}`;
      }
      return '#/plugins';
    default:
      return `#/${route}`;
  }
}
