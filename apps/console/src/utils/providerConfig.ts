/**
 * Version-aware AI Provider Workbench & Quick Start config normalizer (03.1, 04.1, 04.2, 04.3).
 *
 * Reads BOTH native v8 nested `api-keys` (`gemini`, `interactions`, `claude`, `codex`,
 * `meta`, `xai`, `vertex`, `openai-compatibility`) AND legacy top-level arrays
 * (`claude-api-key`, `codex-api-key`, `gemini-api-key`, `vertex-api-key`, `openai-compatibility`),
 * retaining all unknown fields during group/key edits.
 */

export const NATIVE_PROVIDER_FAMILIES = [
  'claude',
  'codex',
  'gemini',
  'interactions',
  'meta',
  'xai',
  'vertex',
  'openai-compatibility',
] as const;

export type ProviderFamilyId = (typeof NATIVE_PROVIDER_FAMILIES)[number];

export interface ProviderModelAlias {
  name: string;
  alias?: string;
  /** Preserved untouched fields on this model object */
  raw?: Record<string, unknown>;
}

export interface ProviderKeyEntry {
  apiKey: string;
  weight?: number | null;
  proxyUrl?: string;
  disabled?: boolean;
  /** Preserved untouched fields on this key object */
  raw: Record<string, unknown>;
}

export interface NormalizedProviderGroup {
  id: string;
  family: ProviderFamilyId;
  groupIndex: number;
  name: string;
  baseUrl: string;
  proxyUrl: string;
  prefix: string;
  priority: number;
  disabled: boolean;
  headers: Record<string, string>;
  excludedModels: string[];
  models: ProviderModelAlias[];
  keys: ProviderKeyEntry[];
  sourceFormat: 'v8_nested' | 'v0_legacy';
  /** Original raw group object so unknown fields are preserved on round-trip writes */
  raw: Record<string, unknown>;
}

export interface QuickStartPreset {
  id: string;
  label: string;
  description: string;
  family: ProviderFamilyId;
  defaultName: string;
  defaultBaseUrl: string;
  defaultModels: ProviderModelAlias[];
  defaultPrefix?: string;
}

export const NEUTRAL_QUICK_START_PRESETS: readonly QuickStartPreset[] = [
  {
    id: 'anthropic-direct',
    label: 'Anthropic API (Claude)',
    description: 'Direct Anthropic Messages API key pool',
    family: 'claude',
    defaultName: 'Anthropic Direct',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModels: [
      { name: 'claude-sonnet-4-6' },
      { name: 'claude-opus-4-6' },
    ],
  },
  {
    id: 'openai-codex',
    label: 'OpenAI / Codex API',
    description: 'OpenAI Responses / Chat Completions API key pool',
    family: 'codex',
    defaultName: 'OpenAI Direct',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModels: [
      { name: 'gpt-5.3-codex' },
      { name: 'gpt-5.2' },
    ],
  },
  {
    id: 'google-gemini',
    label: 'Google Gemini API',
    description: 'Google Generative Language API key pool',
    family: 'gemini',
    defaultName: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModels: [
      { name: 'gemini-2.5-pro' },
      { name: 'gemini-2.5-flash' },
    ],
  },
  {
    id: 'openrouter-compat',
    label: 'OpenRouter (OpenAI-Compatible)',
    description: 'Multi-model OpenAI-compatible gateway via OpenRouter',
    family: 'openai-compatibility',
    defaultName: 'openrouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultPrefix: 'or',
    defaultModels: [
      { name: 'anthropic/claude-sonnet-4', alias: 'or-claude-sonnet' },
      { name: 'openai/gpt-5', alias: 'or-gpt-5' },
    ],
  },
  {
    id: 'deepseek-compat',
    label: 'DeepSeek (OpenAI-Compatible)',
    description: 'DeepSeek OpenAI-compatible endpoint',
    family: 'openai-compatibility',
    defaultName: 'deepseek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModels: [
      { name: 'deepseek-reasoner' },
      { name: 'deepseek-chat' },
    ],
  },
  {
    id: 'custom-compat',
    label: 'Custom OpenAI-Compatible Endpoint',
    description: 'Self-hosted vLLM, Ollama, LiteLLM, or enterprise gateway',
    family: 'openai-compatibility',
    defaultName: 'custom-gateway',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultModels: [{ name: 'local-model' }],
  },
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const asInt = (v: unknown, fallback = 0): number => {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
  return fallback;
};

const LEGACY_FAMILY_MAP: ReadonlyArray<[string, ProviderFamilyId]> = [
  ['claude-api-key', 'claude'],
  ['codex-api-key', 'codex'],
  ['gemini-api-key', 'gemini'],
  ['vertex-api-key', 'vertex'],
  ['openai-compatibility', 'openai-compatibility'],
];

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return out;
}

function normalizeModels(raw: unknown): ProviderModelAlias[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderModelAlias[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ name: item.trim() });
    } else if (isRecord(item)) {
      const name = asStr(item.name ?? item.id);
      const alias = asStr(item.alias);
      if (name || alias) {
        out.push({ name: name || alias, ...(alias ? { alias } : {}), raw: { ...item } });
      }
    }
  }
  return out;
}

function normalizeKeys(group: Record<string, unknown>): ProviderKeyEntry[] {
  if (Array.isArray(group.keys)) {
    return group.keys.filter(isRecord).map((k) => ({
      apiKey: asStr(k['api-key'] ?? k.apiKey),
      weight:
        typeof k.weight === 'number' && Number.isInteger(k.weight)
          ? k.weight
          : null,
      proxyUrl: asStr(k['proxy-url'] ?? k.proxyUrl) || undefined,
      disabled: k.disabled === true,
      raw: { ...k },
    }));
  }
  if (Array.isArray(group['api-key-entries'])) {
    return group['api-key-entries'].filter(isRecord).map((k) => ({
      apiKey: asStr(k['api-key'] ?? k.apiKey),
      weight: typeof k.weight === 'number' && Number.isInteger(k.weight) ? k.weight : null,
      proxyUrl: asStr(k['proxy-url'] ?? k.proxyUrl) || undefined,
      disabled: k.disabled === true,
      raw: { ...k },
    }));
  }
  const singleKey = asStr(group['api-key'] ?? group.apiKey);
  if (singleKey) {
    return [
      {
        apiKey: singleKey,
        weight: typeof group.weight === 'number' ? group.weight : null,
        proxyUrl: asStr(group['proxy-url']) || undefined,
        disabled: group.disabled === true,
        raw: { 'api-key': singleKey },
      },
    ];
  }
  return [];
}

/**
 * 04.1: Normalizes all configured provider groups from either v8 nested `api-keys`
 * or legacy top-level config arrays without losing unused configured groups or
 * duplicating entries.
 */
export function extractConfiguredProviderGroups(rawConfig: unknown): NormalizedProviderGroup[] {
  if (!isRecord(rawConfig)) return [];
  const groups: NormalizedProviderGroup[] = [];
  const v8ApiKeys = isRecord(rawConfig['api-keys']) ? rawConfig['api-keys'] : null;

  if (v8ApiKeys) {
    for (const family of NATIVE_PROVIDER_FAMILIES) {
      const list = v8ApiKeys[family];
      if (!Array.isArray(list)) continue;
      list.forEach((item, idx) => {
        if (!isRecord(item)) return;
        const name = asStr(item.name) || `${family}-${idx + 1}`;
        groups.push({
          id: `v8:${family}:${idx}:${name}`,
          family,
          groupIndex: idx,
          name,
          baseUrl: asStr(item['base-url'] ?? item.baseUrl),
          proxyUrl: asStr(item['proxy-url'] ?? item.proxyUrl),
          prefix: asStr(item.prefix),
          priority: asInt(item.priority, 0),
          disabled: item.disabled === true,
          headers: normalizeHeaders(item.headers),
          excludedModels: Array.isArray(item['excluded-models'])
            ? item['excluded-models'].map(asStr).filter(Boolean)
            : [],
          models: normalizeModels(item.models),
          keys: normalizeKeys(item),
          sourceFormat: 'v8_nested',
          raw: { ...item },
        });
      });
    }
    return groups;
  }

  // Legacy pre-v8 top-level arrays
  for (const [cfgKey, family] of LEGACY_FAMILY_MAP) {
    const list = rawConfig[cfgKey];
    if (!Array.isArray(list)) continue;
    list.forEach((item, idx) => {
      if (!isRecord(item)) return;
      const name = asStr(item.name) || `${family}-${idx + 1}`;
      groups.push({
        id: `v0:${family}:${idx}:${name}`,
        family,
        groupIndex: idx,
        name,
        baseUrl: asStr(item['base-url'] ?? item.baseUrl),
        proxyUrl: asStr(item['proxy-url'] ?? item.proxyUrl),
        prefix: asStr(item.prefix),
        priority: asInt(item.priority, 0),
        disabled: item.disabled === true,
        headers: normalizeHeaders(item.headers),
        excludedModels: Array.isArray(item['excluded-models'])
          ? item['excluded-models'].map(asStr).filter(Boolean)
          : [],
        models: normalizeModels(item.models),
        keys: normalizeKeys(item),
        sourceFormat: 'v0_legacy',
        raw: { ...item },
      });
    });
  }
  return groups;
}

function serializeModelAlias(m: ProviderModelAlias): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(m.raw ?? {}) };
  out.name = m.name;
  if (m.alias?.trim()) {
    out.alias = m.alias.trim();
  } else {
    delete out.alias;
  }
  return out;
}

function serializeKeyEntry(k: ProviderKeyEntry): Record<string, unknown> {
  const ko: Record<string, unknown> = { ...k.raw, 'api-key': k.apiKey };
  delete ko.apiKey;
  delete ko.proxyUrl;
  if (k.weight !== undefined && k.weight !== null) ko.weight = k.weight;
  else delete ko.weight;
  if (k.proxyUrl?.trim()) ko['proxy-url'] = k.proxyUrl.trim();
  else delete ko['proxy-url'];
  if (k.disabled) ko.disabled = true;
  else delete ko.disabled;
  return ko;
}

function applyCommonGroupFields(
  base: Record<string, unknown>,
  group: NormalizedProviderGroup
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  delete out.baseUrl;
  delete out.proxyUrl;

  if (group.name.trim()) out.name = group.name.trim();
  else delete out.name;

  if (group.baseUrl.trim()) out['base-url'] = group.baseUrl.trim();
  else delete out['base-url'];

  if (group.proxyUrl.trim()) out['proxy-url'] = group.proxyUrl.trim();
  else delete out['proxy-url'];

  if (group.prefix.trim()) out.prefix = group.prefix.trim();
  else delete out.prefix;

  if (group.priority !== 0) out.priority = group.priority;
  else delete out.priority;

  if (group.disabled) out.disabled = true;
  else delete out.disabled;

  if (Object.keys(group.headers).length > 0) out.headers = group.headers;
  else delete out.headers;

  if (group.excludedModels.length > 0) out['excluded-models'] = group.excludedModels;
  else delete out['excluded-models'];

  if (group.models.length > 0) {
    out.models = group.models.map(serializeModelAlias);
  } else {
    delete out.models;
  }

  return out;
}

/**
 * 04.2: Serializes a NormalizedProviderGroup back into the v8 wire object while
 * preserving untouched unknown fields on the group, models, and key entries, and
 * removing legacy top-level key fields (`api-key`, `api-key-entries`) so obsolete
 * secrets never survive alongside `keys[]`.
 */
export function serializeProviderGroupForV8(group: NormalizedProviderGroup): Record<string, unknown> {
  const out = applyCommonGroupFields(group.raw, group);
  delete out['api-key'];
  delete out.apiKey;
  delete out['api-key-entries'];
  out.keys = group.keys.map(serializeKeyEntry);
  return out;
}

/**
 * 04.2: Serializes a NormalizedProviderGroup into the legacy `/v0/management` wire shape.
 * - `openai-compatibility` uses `api-key-entries[]` (never `keys[]` or top-level `api-key`).
 * - Native families (`claude`, `codex`, `gemini`, `vertex`) use top-level `api-key`
 *   (never `keys[]` or `api-key-entries[]`).
 * Preserves all untouched group and model metadata.
 */
export function serializeProviderGroupForV0(group: NormalizedProviderGroup): Record<string, unknown> {
  const out = applyCommonGroupFields(group.raw, group);
  delete out.keys;
  delete out.apiKey;

  if (group.family === 'openai-compatibility') {
    delete out['api-key'];
    out['api-key-entries'] = group.keys.map(serializeKeyEntry);
    return out;
  }

  delete out['api-key-entries'];
  const primary = group.keys[0];
  if (primary) {
    const keyExtras: Record<string, unknown> = { ...primary.raw };
    delete keyExtras.apiKey;
    delete keyExtras.proxyUrl;
    Object.assign(out, keyExtras);
    out['api-key'] = primary.apiKey;
    if (primary.weight !== undefined && primary.weight !== null) out.weight = primary.weight;
    else if ('weight' in out && primary.weight === null) delete out.weight;
    if (primary.proxyUrl?.trim()) out['proxy-url'] = primary.proxyUrl.trim();
    if (primary.disabled) out.disabled = true;
  } else {
    delete out['api-key'];
  }
  return out;
}

/**
 * Version-aware provider group serializer. Dispatches to legacy v0 serialization
 * when connected to `/v0/management` (or when `apiVersion === 'v0'`) and v8 nested
 * serialization otherwise.
 */
export function serializeProviderGroup(
  group: NormalizedProviderGroup,
  apiVersion: 'v8' | 'v0' = 'v8'
): Record<string, unknown> {
  if (apiVersion === 'v0') {
    return serializeProviderGroupForV0(group);
  }
  return serializeProviderGroupForV8(group);
}

/**
 * Version-aware provider family array serializer. For legacy v0 native families,
 * if a group carries multiple keys, each key is emitted as a sibling legacy object
 * so no keys are silently dropped on v0 writes.
 */
export function serializeProviderGroupsForWire(
  groups: readonly NormalizedProviderGroup[],
  apiVersion: 'v8' | 'v0' = 'v8'
): Array<Record<string, unknown>> {
  if (apiVersion === 'v8') {
    return groups.map(serializeProviderGroupForV8);
  }
  const out: Array<Record<string, unknown>> = [];
  for (const g of groups) {
    if (g.family === 'openai-compatibility' || g.keys.length <= 1) {
      out.push(serializeProviderGroupForV0(g));
    } else {
      for (const k of g.keys) {
        out.push(serializeProviderGroupForV0({ ...g, keys: [k] }));
      }
    }
  }
  return out;
}

/**
 * 04.3: Validates provider group before write (duplicate aliases, invalid pool weights, missing URL/keys).
 */
export function validateProviderGroup(group: NormalizedProviderGroup): string | null {
  if (group.family === 'openai-compatibility' && !group.name.trim()) {
    return 'Compatibility group requires a unique name.';
  }
  if (group.family === 'openai-compatibility' && !group.baseUrl.trim()) {
    return 'Compatibility group requires a base URL.';
  }
  if (group.baseUrl.trim()) {
    try {
      const u = new URL(group.baseUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return 'Base URL must use http:// or https://.';
      }
    } catch {
      return 'Base URL is not a valid URL.';
    }
  }
  if (group.keys.length === 0) {
    return 'Add at least one API key entry.';
  }
  for (let i = 0; i < group.keys.length; i++) {
    const k = group.keys[i];
    if (!k.apiKey.trim()) return `Key #${i + 1} cannot be empty.`;
    if (k.weight !== undefined && k.weight !== null && (!Number.isInteger(k.weight) || k.weight < 0)) {
      return `Key #${i + 1} weight must be a non-negative integer.`;
    }
  }
  const seenAliases = new Set<string>();
  for (const m of group.models) {
    const key = (m.alias || m.name).trim().toLowerCase();
    if (!key) return 'Model entry name cannot be empty.';
    if (seenAliases.has(key)) {
      return `Duplicate model alias "${m.alias || m.name}" in group.`;
    }
    seenAliases.add(key);
  }
  return null;
}

/**
 * Known token semantics only for verified families — avoids guessing for unknown families (04.1).
 */
export function knownTokenSemanticsForFamily(family: string): string {
  const f = family.toLowerCase();
  if (f === 'claude' || f === 'anthropic') return 'independent';
  if (f === 'gemini' || f === 'antigravity' || f === 'vertex') return 'separate_reasoning';
  if (f === 'codex' || f === 'openai') return 'subset';
  return 'unknown (provider-dependent)';
}
