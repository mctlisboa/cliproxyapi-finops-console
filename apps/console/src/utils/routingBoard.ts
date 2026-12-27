/**
 * Pure Routing Board data normalizer & route previewer modeled on
 * Cli-Proxy-API-Management-Center v1.29.9 `src/services/api/routing.ts`.
 *
 * Separates core CLIProxyAPI routing settings (strategy, priority tiers, weights,
 * session affinity, retries, cooldowns) from registered native plugins and their
 * configured priorities.
 */

export type RoutingStrategy = 'round-robin' | 'weighted-round-robin' | 'fill-first';

export const ROUTING_KEY_FAMILIES = [
  'gemini',
  'interactions',
  'codex',
  'meta',
  'xai',
  'claude',
  'vertex',
] as const;

export type RoutingKeyFamily = (typeof ROUTING_KEY_FAMILIES)[number];

export interface RoutingSettings {
  strategy: RoutingStrategy;
  sessionAffinity: boolean;
  requestRetry: number;
  maxRetryCredentials: number;
  forceModelPrefix: boolean;
}

export interface RoutingCooldownEntry {
  model: string;
  untilMs: number;
  reason?: string;
}

export interface RoutingMemberWeight {
  index: number;
  weight: number | null;
  label: string;
}

export interface RoutingMember {
  key: string;
  kind: 'apiKey' | 'compat' | 'credential';
  family: string;
  name: string;
  detail: string;
  priority: number;
  weights: RoutingMemberWeight[];
  keyCount: number;
  disabled: boolean;
  locked: boolean;
  unavailable: boolean;
  prefix: string;
  excludedModels: string[];
  models: string[];
  cooldowns: RoutingCooldownEntry[];
  location:
    | { kind: 'apiKey'; family: RoutingKeyFamily; groupIndex: number; keyIndex: number }
    | { kind: 'compat'; groupIndex: number; name: string }
    | { kind: 'credential'; name: string };
}

export interface RoutingBoard {
  members: RoutingMember[];
  settings: RoutingSettings;
}

export interface RoutingPriorityTier {
  priority: number;
  members: RoutingMember[];
}

export interface ModelRoutePreviewItem {
  member: RoutingMember;
  status: 'eligible' | 'cooling_down' | 'disabled' | 'excluded' | 'unavailable';
  reason: string;
  cooldownRemainingMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const readText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const readInt = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
};

const readStringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(readText).filter(Boolean) : [];

const readPath = (root: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((acc, key) => (isRecord(acc) ? acc[key] : undefined), root);

export function maskSecretKey(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}••••`;
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function normalizeRoutingStrategy(value: unknown): RoutingStrategy {
  const norm = readText(value).toLowerCase().replace(/[\s_]+/g, '-');
  if (norm === 'weighted-round-robin' || norm === 'weightedroundrobin' || norm === 'wrr') {
    return 'weighted-round-robin';
  }
  if (norm === 'fill-first' || norm === 'fillfirst' || norm === 'ff') {
    return 'fill-first';
  }
  return 'round-robin';
}

export function readRoutingSettings(raw: unknown): RoutingSettings {
  const routing = readPath(raw, ['routing']);
  const legacyStrategy = isRecord(raw) ? raw['routing-strategy'] : undefined;
  return {
    strategy: normalizeRoutingStrategy(readPath(routing, ['strategy']) ?? legacyStrategy),
    sessionAffinity: readPath(routing, ['session-affinity']) === true,
    requestRetry: Math.max(
      0,
      readInt(readPath(routing, ['retry', 'request-retry'])) ??
        readInt(isRecord(raw) ? raw['request-retry'] : undefined) ??
        0
    ),
    maxRetryCredentials: Math.max(
      0,
      readInt(readPath(routing, ['retry', 'max-retry-credentials'])) ?? 0
    ),
    forceModelPrefix: readPath(routing, ['force-model-prefix']) === true,
  };
}

function readHost(raw: unknown): string {
  const text = readText(raw);
  if (!text) return '';
  try {
    return new URL(text).host || text;
  } catch {
    return text;
  }
}

function readModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = readText(item.alias) || readText(item.name);
    if (id && !seen.has(id.toLowerCase())) {
      seen.add(id.toLowerCase());
      ids.push(id);
    }
  }
  return ids;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const t = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      const n = Number(t);
      if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
    }
    const ms = new Date(t).getTime();
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function extractCooldowns(file: Record<string, unknown>): RoutingCooldownEntry[] {
  const out: RoutingCooldownEntry[] = [];
  const snap = file.cooldown_snapshot ?? file.cooldownSnapshot;
  if (isRecord(snap)) {
    const entries = snap.models ?? snap.entries ?? snap;
    if (isRecord(entries)) {
      for (const [model, val] of Object.entries(entries)) {
        if (isRecord(val)) {
          const untilMs = parseTimestampMs(val.until ?? val.next_retry_after ?? val.expires_at ?? val.until_ms);
          if (untilMs) {
            out.push({ model, untilMs, reason: readText(val.reason || val.status_message) || undefined });
          }
        } else {
          const untilMs = parseTimestampMs(val);
          if (untilMs) out.push({ model, untilMs });
        }
      }
    }
  }
  const topRetry = parseTimestampMs(file.next_retry_after ?? file.nextRetryAfter ?? file.cooldown_until);
  if (topRetry && out.length === 0) {
    out.push({
      model: '*',
      untilMs: topRetry,
      reason: readText(file.status_message ?? file.statusMessage) || undefined,
    });
  }
  return out;
}

export function buildRoutingBoard(
  rawConfig: unknown,
  credentialFiles: readonly Record<string, unknown>[]
): RoutingBoard {
  const members: RoutingMember[] = [];

  for (const family of ROUTING_KEY_FAMILIES) {
    const groups = readPath(rawConfig, ['api-keys', family]);
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (!isRecord(group) || !Array.isArray(group.keys)) return;
      group.keys.forEach((keyObj, keyIndex) => {
        if (!isRecord(keyObj)) return;
        const effective: Record<string, unknown> = { ...group };
        for (const [k, v] of Object.entries(keyObj)) {
          if (v !== null) effective[k] = v;
        }
        const masked = maskSecretKey(readText(keyObj['api-key']));
        const excludedModels = readStringList(effective['excluded-models']);
        const groupName = readText(group.name);
        const host = readHost(group['base-url']);
        members.push({
          key: `key:${family}:${groupIndex}:${keyIndex}`,
          kind: 'apiKey',
          family,
          name: groupName || host || family,
          detail: [host && host !== groupName ? host : '', masked].filter(Boolean).join(' · '),
          priority: readInt(effective.priority) ?? 0,
          weights: [{ index: 0, weight: readInt(keyObj.weight), label: masked || `#${keyIndex + 1}` }],
          keyCount: 1,
          disabled: excludedModels.includes('*'),
          locked: false,
          unavailable: false,
          prefix: readText(effective.prefix),
          excludedModels,
          models: readModelIds(effective.models),
          cooldowns: [],
          location: { kind: 'apiKey', family, groupIndex, keyIndex },
        });
      });
    });
  }

  const compatGroups = readPath(rawConfig, ['api-keys', 'openai-compatibility']);
  if (Array.isArray(compatGroups)) {
    compatGroups.forEach((group, groupIndex) => {
      if (!isRecord(group)) return;
      const keys = Array.isArray(group.keys) ? group.keys.filter(isRecord) : [];
      const name = readText(group.name) || `compat-${groupIndex + 1}`;
      members.push({
        key: `compat:${groupIndex}`,
        kind: 'compat',
        family: 'openai-compatibility',
        name,
        detail: readHost(group['base-url']),
        priority: readInt(group.priority) ?? 0,
        weights: keys.map((k, idx) => ({
          index: idx,
          weight: readInt(k.weight),
          label: maskSecretKey(readText(k['api-key'])) || `#${idx + 1}`,
        })),
        keyCount: Math.max(1, keys.length),
        disabled: group.disabled === true,
        locked: false,
        unavailable: false,
        prefix: readText(group.prefix),
        excludedModels: [],
        models: readModelIds(group.models),
        cooldowns: [],
        location: { kind: 'compat', groupIndex, name },
      });
    });
  }

  for (const file of credentialFiles) {
    if (!isRecord(file)) continue;
    const name = readText(file.name);
    if (!name) continue;
    const base = name.replace(/\.json$/i, '');
    const primary = readText(file.email) || readText(file.project_id ?? file.projectId) || base;
    const runtimeOnly =
      file.runtime_only === true ||
      file.runtimeOnly === true ||
      readText(file.runtime_only ?? file.runtimeOnly).toLowerCase() === 'true';

    members.push({
      key: `cred:${name}`,
      kind: 'credential',
      family: readText(file.type) || readText(file.provider) || 'unknown',
      name: primary,
      detail: primary.toLowerCase() === base.toLowerCase() ? '' : base,
      priority: readInt(file.priority) ?? 0,
      weights: [{ index: 0, weight: readInt(file.weight), label: primary }],
      keyCount: 1,
      disabled: file.disabled === true,
      locked: runtimeOnly,
      unavailable: file.unavailable === true,
      prefix: readText(file.prefix),
      excludedModels: readStringList(file.excluded_models ?? file.excludedModels),
      models: [],
      cooldowns: extractCooldowns(file),
      location: { kind: 'credential', name },
    });
  }

  return {
    members,
    settings: readRoutingSettings(rawConfig),
  };
}

export function groupMembersByPriority(members: readonly RoutingMember[]): RoutingPriorityTier[] {
  const byPrio = new Map<number, RoutingMember[]>();
  for (const m of members) {
    const list = byPrio.get(m.priority) ?? [];
    list.push(m);
    byPrio.set(m.priority, list);
  }
  return Array.from(byPrio.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([priority, list]) => ({
      priority,
      members: [...list].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

function wildcardMatches(pattern: string, target: string): boolean {
  const p = pattern.trim().toLowerCase();
  const t = target.trim().toLowerCase();
  if (!p) return false;
  if (p === '*') return true;
  if (!p.includes('*')) return p === t;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(t);
}

export function previewRouteForModel(
  board: RoutingBoard,
  modelQuery: string,
  nowMs = Date.now()
): ModelRoutePreviewItem[] {
  const q = modelQuery.trim();
  return [...board.members]
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
    .map((member): ModelRoutePreviewItem => {
      if (member.disabled) {
        return { member, status: 'disabled', reason: 'Disabled' };
      }
      if (member.unavailable) {
        return { member, status: 'unavailable', reason: 'Unavailable' };
      }
      if (q) {
        if (member.excludedModels.some((pat) => wildcardMatches(pat, q))) {
          return { member, status: 'excluded', reason: 'Excluded by model rule' };
        }
        if (member.models.length > 0 && !member.models.some((m) => wildcardMatches(m, q))) {
          return { member, status: 'excluded', reason: 'Model not in configured list' };
        }
      }
      const activeCooldown = member.cooldowns.find(
        (cd) => cd.untilMs > nowMs && (!q || cd.model === '*' || wildcardMatches(cd.model, q))
      );
      if (activeCooldown) {
        return {
          member,
          status: 'cooling_down',
          reason: activeCooldown.reason || `Cooling down (${activeCooldown.model})`,
          cooldownRemainingMs: Math.max(0, activeCooldown.untilMs - nowMs),
        };
      }
      return { member, status: 'eligible', reason: `Priority ${member.priority}` };
    });
}

/**
 * Extracts configured native plugin priorities from raw v8 config (`plugins.configs`).
 */
export function extractConfiguredPluginConfigs(
  rawConfig: unknown
): Record<string, Record<string, unknown>> {
  const configs = readPath(rawConfig, ['plugins', 'configs']);
  if (!isRecord(configs)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, val] of Object.entries(configs)) {
    if (isRecord(val)) {
      out[id] = val;
    }
  }
  return out;
}

/**
 * Computes a deterministic pre-save fingerprint across BOTH routing/api-key config
 * AND credential priorities/weights/disabled flags retrieved from `/credentials` (Q04).
 * Any concurrent operator modification to config OR credential scheduling fields
 * changes this fingerprint and aborts the save before writing.
 */
export function buildRoutingFingerprint(
  rawConfig: unknown,
  credentialFiles: readonly Record<string, unknown>[]
): string {
  const creds = credentialFiles
    .filter(isRecord)
    .map((f) => ({
      name: readText(f.name),
      priority: readInt(f.priority) ?? 0,
      weight: readInt(f.weight),
      disabled: f.disabled === true,
    }))
    .filter((c) => Boolean(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  return JSON.stringify({
    routing: isRecord(rawConfig) ? (rawConfig.routing ?? null) : null,
    'api-keys': isRecord(rawConfig) ? (rawConfig['api-keys'] ?? null) : null,
    credentials: creds,
  });
}
