/**
 * Pure Routing Board data normalizer & route previewer modeled on
 * CLIProxyAPI v8.1.38 (`sdk/cliproxy/auth/cooldown_view.go`, `selector.go`)
 * and Cli-Proxy-API-Management-Center v1.29.9 (`src/features/routing/logic.ts`).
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
  scope: 'credential' | 'model';
  model: string;
  untilMs: number;
  remainingMs?: number;
  reason?: string;
}

export interface RoutingMemberWeight {
  index: number;
  weight: number | null;
  label: string;
}

export type CatalogStatus = 'loaded' | 'empty' | 'error' | 'unknown';

export interface RoutingMember {
  key: string;
  kind: 'apiKey' | 'compat' | 'credential';
  family: string;
  name: string;
  detail: string;
  authIndex?: string;
  priority: number;
  weights: RoutingMemberWeight[];
  keyCount: number;
  disabled: boolean;
  locked: boolean;
  unavailable: boolean;
  prefix: string;
  excludedModels: string[];
  models: string[];
  catalogStatus: CatalogStatus;
  /** Distinguish null/absent (unknown) vs empty [] vs active cooldowns (10.1). */
  cooldownsKnown: boolean;
  cooldowns: RoutingCooldownEntry[];
  location:
    | { kind: 'apiKey'; family: RoutingKeyFamily; groupIndex: number; keyIndex: number }
    | { kind: 'compat'; groupIndex: number; name: string }
    | { kind: 'credential'; name: string; authIndex?: string };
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
  status: 'eligible' | 'cooling_down' | 'disabled' | 'excluded' | 'unavailable' | 'unknown';
  tierRole: 'serving' | 'standby' | 'ineligible' | 'unknown';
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
    forceModelPrefix:
      readPath(routing, ['force-model-prefix']) === true ||
      (isRecord(raw) && raw['force-model-prefix'] === true),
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
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !seen.has(id.toLowerCase())) {
        seen.add(id.toLowerCase());
        ids.push(id);
      }
      continue;
    }
    if (!isRecord(item)) continue;
    const alias = readText(item.alias);
    const name = readText(item.name) || readText(item.id);
    for (const candidate of [alias, name]) {
      if (candidate && !seen.has(candidate.toLowerCase())) {
        seen.add(candidate.toLowerCase());
        ids.push(candidate);
      }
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

/**
 * 10.1: Consumes CLIProxyAPI core's authoritative `cooldowns[]` array
 * (`{ scope, model_key, retry_at, remaining_ms, reason }`), distinguishing
 * null/absent (unknown) from [] (no cooldowns) and active records.
 * Retains legacy `cooldown_snapshot` / `next_retry_after` fallback ONLY when
 * `cooldowns` is absent.
 */
export function extractCooldowns(
  file: Record<string, unknown>,
  nowMs = Date.now()
): { known: boolean; entries: RoutingCooldownEntry[] } {
  if (Array.isArray(file.cooldowns)) {
    const out: RoutingCooldownEntry[] = [];
    for (const item of file.cooldowns) {
      if (!isRecord(item)) continue;
      const scopeRaw = readText(item.scope).toLowerCase();
      const modelKey = readText(item.model_key ?? item.modelKey ?? item.model);
      const scope: 'credential' | 'model' =
        scopeRaw === 'credential' || !modelKey || modelKey === '*' ? 'credential' : 'model';
      const remainingMsRaw =
        typeof item.remaining_ms === 'number' && Number.isFinite(item.remaining_ms)
          ? item.remaining_ms
          : typeof item.remaining_seconds === 'number' && Number.isFinite(item.remaining_seconds)
          ? item.remaining_seconds * 1000
          : undefined;
      let untilMs = parseTimestampMs(
        item.retry_at ?? item.retryAt ?? item.until ?? item.until_ms ?? item.next_retry_after ?? item.expires_at
      );
      if (!untilMs && remainingMsRaw !== undefined && remainingMsRaw > 0) {
        untilMs = nowMs + Math.round(remainingMsRaw);
      }
      if (!untilMs) continue;
      out.push({
        scope,
        model: scope === 'credential' ? '*' : modelKey,
        untilMs,
        remainingMs: remainingMsRaw,
        reason: readText(item.reason ?? item.status_message ?? item.message) || undefined,
      });
    }
    return { known: true, entries: out };
  }

  // Explicitly null cooldowns means unknown snapshot (do not fabricate empty)
  if ('cooldowns' in file && file.cooldowns === null) {
    return { known: false, entries: [] };
  }

  // Legacy fallback only when authoritative `cooldowns` array is absent
  const out: RoutingCooldownEntry[] = [];
  const snap = file.cooldown_snapshot ?? file.cooldownSnapshot;
  if (isRecord(snap)) {
    const entries = snap.models ?? snap.entries ?? snap;
    if (isRecord(entries)) {
      for (const [model, val] of Object.entries(entries)) {
        if (isRecord(val)) {
          const untilMs = parseTimestampMs(val.until ?? val.next_retry_after ?? val.expires_at ?? val.until_ms);
          if (untilMs) {
            out.push({
              scope: model === '*' ? 'credential' : 'model',
              model,
              untilMs,
              reason: readText(val.reason || val.status_message) || undefined,
            });
          }
        } else {
          const untilMs = parseTimestampMs(val);
          if (untilMs) {
            out.push({
              scope: model === '*' ? 'credential' : 'model',
              model,
              untilMs,
            });
          }
        }
      }
    }
  }
  const topRetry = parseTimestampMs(file.next_retry_after ?? file.nextRetryAfter ?? file.cooldown_until);
  if (topRetry && out.length === 0) {
    out.push({
      scope: 'credential',
      model: '*',
      untilMs: topRetry,
      reason: readText(file.status_message ?? file.statusMessage) || undefined,
    });
  }
  return { known: snap !== undefined || topRetry !== null, entries: out };
}

export interface BuildRoutingBoardOptions {
  /** Pre-fetched per-credential model IDs keyed by credential filename. */
  credentialModels?: Readonly<Record<string, { models: string[]; status: CatalogStatus }>>;
  /** Pre-fetched per-channel model IDs keyed by provider family. */
  channelModels?: Readonly<Record<string, { models: string[]; status: CatalogStatus }>>;
  nowMs?: number;
}

export function buildRoutingBoard(
  rawConfig: unknown,
  credentialFiles: readonly Record<string, unknown>[],
  options: BuildRoutingBoardOptions = {}
): RoutingBoard {
  const members: RoutingMember[] = [];
  const nowMs = options.nowMs ?? Date.now();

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
        const configuredModels = readModelIds(effective.models);
        const chanCatalog = options.channelModels?.[family];
        const models =
          configuredModels.length > 0
            ? configuredModels
            : chanCatalog?.models ?? [];
        const catalogStatus: CatalogStatus =
          configuredModels.length > 0
            ? 'loaded'
            : chanCatalog?.status ?? 'unknown';

        members.push({
          key: `key:${family}:${groupIndex}:${keyIndex}`,
          kind: 'apiKey',
          family,
          name: groupName || host || family,
          detail: [host && host !== groupName ? host : '', masked].filter(Boolean).join(' · '),
          priority: readInt(effective.priority) ?? 0,
          weights: [{ index: 0, weight: readInt(keyObj.weight), label: masked || `#${keyIndex + 1}` }],
          keyCount: 1,
          disabled: excludedModels.includes('*') || group.disabled === true || keyObj.disabled === true,
          locked: false,
          unavailable: false,
          prefix: readText(effective.prefix),
          excludedModels,
          models,
          catalogStatus,
          cooldownsKnown: true,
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
      const configuredModels = readModelIds(group.models);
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
        excludedModels: readStringList(group['excluded-models']),
        models: configuredModels,
        catalogStatus: configuredModels.length > 0 ? 'loaded' : 'unknown',
        cooldownsKnown: true,
        cooldowns: [],
        location: { kind: 'compat', groupIndex, name },
      });
    });
  }

  // Global OAuth exclusions from config (`oauth-excluded-models` or `oauth.excluded-models`)
  const oauthExcludedMap = (
    isRecord(readPath(rawConfig, ['oauth', 'excluded-models']))
      ? readPath(rawConfig, ['oauth', 'excluded-models'])
      : isRecord(rawConfig) && isRecord(rawConfig['oauth-excluded-models'])
      ? rawConfig['oauth-excluded-models']
      : {}
  ) as Record<string, unknown>;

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
    const family = readText(file.type) || readText(file.provider) || 'unknown';
    const authIndex = readText(file.auth_index ?? file.authIndex) || undefined;
    const cd = extractCooldowns(file, nowMs);

    const inlineModels = readModelIds(file.models);
    const fetchedCred = options.credentialModels?.[name];
    const fetchedChan = options.channelModels?.[family.toLowerCase()];
    let models: string[] = [];
    let catalogStatus: CatalogStatus = 'unknown';
    if (inlineModels.length > 0) {
      models = inlineModels;
      catalogStatus = 'loaded';
    } else if (fetchedCred) {
      models = fetchedCred.models;
      catalogStatus = fetchedCred.status;
    } else if (fetchedChan) {
      models = fetchedChan.models;
      catalogStatus = fetchedChan.status;
    }

    const globalExcl = readStringList(oauthExcludedMap[family.toLowerCase()] ?? oauthExcludedMap[family]);
    const fileExcl = readStringList(file.excluded_models ?? file.excludedModels);
    const mergedExcl = Array.from(new Set([...globalExcl, ...fileExcl]));

    members.push({
      key: authIndex ? `cred:${name}:${authIndex}` : `cred:${name}`,
      kind: 'credential',
      family,
      name: primary,
      detail: primary.toLowerCase() === base.toLowerCase() ? '' : base,
      authIndex,
      priority: readInt(file.priority) ?? 0,
      weights: [{ index: 0, weight: readInt(file.weight), label: primary }],
      keyCount: 1,
      disabled: file.disabled === true,
      locked: runtimeOnly,
      unavailable: file.unavailable === true,
      prefix: readText(file.prefix),
      excludedModels: mergedExcl,
      models,
      catalogStatus,
      cooldownsKnown: cd.known,
      cooldowns: cd.entries,
      location: { kind: 'credential', name, authIndex },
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

function effectiveMemberTotalWeight(member: RoutingMember): number {
  if (member.weights.length === 0) return 1;
  return member.weights.reduce((sum, w) => sum + (w.weight === null ? 1 : Math.max(0, w.weight)), 0);
}

export function previewRouteForModel(
  board: RoutingBoard,
  modelQuery: string,
  nowMs = Date.now()
): ModelRoutePreviewItem[] {
  const q = modelQuery.trim();
  const isWrr = board.settings.strategy === 'weighted-round-robin';

  const evaluated = [...board.members]
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
    .map((member): ModelRoutePreviewItem => {
      if (member.disabled) {
        return { member, status: 'disabled', tierRole: 'ineligible', reason: 'Disabled' };
      }
      if (member.unavailable) {
        return { member, status: 'unavailable', tierRole: 'ineligible', reason: 'Unavailable' };
      }
      if (isWrr && effectiveMemberTotalWeight(member) <= 0) {
        return {
          member,
          status: 'excluded',
          tierRole: 'ineligible',
          reason: 'Zero weight under weighted-round-robin',
        };
      }

      // Evaluate prefix matching & unprefixed model ID for model-level checks
      let unprefixedModel = q;
      if (q) {
        if (member.prefix) {
          const prefWithSlash = `${member.prefix}/`;
          if (q.toLowerCase().startsWith(prefWithSlash.toLowerCase())) {
            unprefixedModel = q.slice(prefWithSlash.length);
          } else if (board.settings.forceModelPrefix) {
            return {
              member,
              status: 'excluded',
              tierRole: 'ineligible',
              reason: `Prefix "${member.prefix}/" required (force-model-prefix enabled)`,
            };
          }
        }

        if (
          member.excludedModels.some(
            (pat) => wildcardMatches(pat, q) || wildcardMatches(pat, unprefixedModel)
          )
        ) {
          return {
            member,
            status: 'excluded',
            tierRole: 'ineligible',
            reason: 'Excluded by model rule',
          };
        }

        // 10.2: Never assume an empty/unloaded catalog supports an arbitrary model!
        if (member.catalogStatus === 'error') {
          return {
            member,
            status: 'unknown',
            tierRole: 'unknown',
            reason: 'Model catalog read failed (eligibility unknown)',
          };
        }
        if (member.catalogStatus === 'unknown' || member.models.length === 0) {
          return {
            member,
            status: 'unknown',
            tierRole: 'unknown',
            reason: 'Model catalog unavailable (cannot confirm eligibility)',
          };
        }

        const matchedModel = member.models.some(
          (m) =>
            wildcardMatches(m, q) ||
            wildcardMatches(m, unprefixedModel) ||
            (member.prefix && wildcardMatches(`${member.prefix}/${m}`, q))
        );
        if (!matchedModel) {
          return {
            member,
            status: 'excluded',
            tierRole: 'ineligible',
            reason: 'Model not in member catalog',
          };
        }
      }

      const activeCooldown = member.cooldowns.find(
        (cd) =>
          cd.untilMs > nowMs &&
          (!q ||
            cd.scope === 'credential' ||
            cd.model === '*' ||
            wildcardMatches(cd.model, q) ||
            wildcardMatches(cd.model, unprefixedModel))
      );
      if (activeCooldown) {
        return {
          member,
          status: 'cooling_down',
          tierRole: 'ineligible',
          reason:
            activeCooldown.reason ||
            (activeCooldown.scope === 'credential'
              ? 'Credential cooling down'
              : `Model cooling down (${activeCooldown.model})`),
          cooldownRemainingMs: Math.max(0, activeCooldown.untilMs - nowMs),
        };
      }

      return {
        member,
        status: 'eligible',
        tierRole: 'standby',
        reason: `Priority ${member.priority}`,
      };
    });

  // Compute highest eligible priority tier -> 'serving', lower eligible tiers -> 'standby'
  let servingPriority: number | null = null;
  for (const item of evaluated) {
    if (item.status === 'eligible') {
      if (servingPriority === null || item.member.priority > servingPriority) {
        servingPriority = item.member.priority;
      }
    }
  }

  return evaluated.map((item) => {
    if (item.status !== 'eligible') return item;
    return {
      ...item,
      tierRole: item.member.priority === servingPriority ? 'serving' : 'standby',
    };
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
 */
export function buildRoutingFingerprint(
  rawConfig: unknown,
  credentialFiles: readonly Record<string, unknown>[]
): string {
  const creds = credentialFiles
    .filter(isRecord)
    .map((f) => ({
      name: readText(f.name),
      auth_index: readText(f.auth_index ?? f.authIndex),
      priority: readInt(f.priority) ?? 0,
      weight: readInt(f.weight),
      disabled: f.disabled === true,
    }))
    .filter((c) => Boolean(c.name))
    .sort((a, b) => a.name.localeCompare(b.name) || a.auth_index.localeCompare(b.auth_index));

  return JSON.stringify({
    routing: isRecord(rawConfig) ? (rawConfig.routing ?? null) : null,
    'api-keys': isRecord(rawConfig) ? (rawConfig['api-keys'] ?? null) : null,
    credentials: creds,
  });
}
