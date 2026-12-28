import type { QuotaSnapshotDTO, UpstreamAccountDTO } from '@cliproxy-finops/analytics-contracts';
import type { ManagementApiAdapter } from './managementAdapter.ts';

/**
 * Provider quota refresh layer for Codex, Claude, and Antigravity.
 *
 * Security & Correctness Guarantees:
 * - Only queries fixed, allowlisted, read-only usage endpoints via Management API proxyApiCall.
 * - Never sends OAuth tokens, id_tokens, or credential secrets to Analytics.
 * - Never calls reset-credit consumption, cooldown reset, or account setting write endpoints.
 * - Resolves accounts strictly by (proxy_instance_id, provider_id) + exact stable credential
 *   identifiers (never email alone, never substring matching); detects ambiguous multi-matches.
 * - Classifies Codex windows strictly by returned duration (never guesses 5h/7d or 100% usage).
 * - Preserves per-window last valid observations across empty, partial, and failed refreshes.
 */

export const FIXED_PROVIDER_QUOTA_URLS = {
  codexUsage: 'https://chatgpt.com/backend-api/wham/usage',
  claudeUsage: 'https://api.anthropic.com/api/oauth/usage',
  claudeProfile: 'https://api.anthropic.com/api/oauth/profile',
  antigravityQuotaUrls: [
    'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
    'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary',
    'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  ] as const,
} as const;

const CLAUDE_HEADERS: Record<string, string> = {
  'User-Agent': 'claude-cli/2.1.280 (external, cli)',
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'anthropic-beta': 'oauth-2025-04-20',
  Accept: 'application/json',
};

const CODEX_HEADERS: Record<string, string> = {
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)',
};

const ANTIGRAVITY_HEADERS: Record<string, string> = {
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'User-Agent': 'antigravity/hub/2.23.0 darwin/arm64',
};

const FIVE_HOUR_SECONDS = 18_000;
const SEVEN_DAY_SECONDS = 604_800;
const MIN_MONTH_SECONDS = 28 * 24 * 60 * 60;
const MAX_MONTH_SECONDS = 31 * 24 * 60 * 60;

export type SupportedQuotaProvider = 'claude' | 'codex' | 'antigravity';

export type CredentialIdentityStatus = 'matched' | 'idle_unregistered' | 'ambiguous';

export type QuotaRefreshOutcome =
  | 'complete'
  | 'partial'
  | 'empty_response'
  | 'error'
  | 'cached'
  | 'missing_project_id'
  | 'unsupported_provider';

export interface SkippedQuotaCredential {
  credentialName: string;
  providerId: string;
  accountLabel: string;
  reason: 'disabled' | 'unsupported_provider';
  detail: string;
}

export function classifyQuotaCredentials(
  credentials: readonly ManagementCredentialFile[]
): {
  eligible: Array<{ file: ManagementCredentialFile; providerId: SupportedQuotaProvider }>;
  skipped: SkippedQuotaCredential[];
} {
  const eligible: Array<{ file: ManagementCredentialFile; providerId: SupportedQuotaProvider }> = [];
  const skipped: SkippedQuotaCredential[] = [];
  for (const c of credentials) {
    const rawProv = (asTrimmedString(c.type) ?? asTrimmedString(c.provider) ?? 'unknown').toLowerCase();
    const label = asTrimmedString(c.label) ?? asTrimmedString(c.email) ?? c.name;
    if (c.disabled === true) {
      skipped.push({
        credentialName: c.name,
        providerId: rawProv,
        accountLabel: label,
        reason: 'disabled',
        detail: 'Credential is disabled in CLIProxyAPI',
      });
      continue;
    }
    const providerId = detectQuotaProvider(c);
    if (!providerId) {
      skipped.push({
        credentialName: c.name,
        providerId: rawProv,
        accountLabel: label,
        reason: 'unsupported_provider',
        detail: `Provider "${rawProv}" does not have a built-in read-only quota adapter (supported: claude, codex, antigravity)`,
      });
      continue;
    }
    eligible.push({ file: c, providerId });
  }
  return { eligible, skipped };
}

export type ProxyInstanceResolutionStatus =
  | 'resolved'
  | 'ambiguous'
  | 'stale_binding'
  | 'binding_conflict';

export type ProxyInstanceResolutionSource =
  | 'explicit_binding'
  | 'management_config'
  | 'server_id'
  | 'single_known_instance'
  | 'ambiguous_multiple'
  | 'stale_explicit_binding'
  | 'conflicting_explicit_binding'
  | 'local_only';

export interface ProxyInstanceResolution {
  status: ProxyInstanceResolutionStatus;
  instanceId: string;
  source: ProxyInstanceResolutionSource;
  candidates: string[];
  /** Set when a saved explicit binding was rejected as stale or conflicting with authoritative evidence. */
  invalidBindingId?: string;
  /** Valid candidate suggested to replace a stale/conflicting binding when unambiguous. */
  suggestedInstanceId?: string;
  reason?: string;
}

/**
 * Resolves the active proxy_instance_id for a Management API connection without
 * relying on heartbeat arrival order (`collectors[0]`) (Q03 + A01).
 *
 * Validation & Precedence:
 *   1. Explicit operator binding for this management connection — VALIDATED against
 *      current connection evidence:
 *        - If the connected proxy's authoritative Usage Observer plugin reports a
 *          different `managementPluginInstanceId`, returns `binding_conflict` (blocks writes).
 *        - Else if known Analytics instances exist and the saved binding is NOT among
 *          them, returns `stale_binding` (blocks writes; prevents persisting to an
 *          obsolete instance after proxy replacement at the same URL).
 *        - Otherwise resolves to the validated explicit binding.
 *   2. Authoritative instance ID read directly from the connected proxy's
 *      Usage Observer plugin config (`proxy_instance_id`).
 *   3. Exact match of the proxy's `/server/server-id` against known instances.
 *   4. Single unambiguous known instance across collectors & upstream accounts.
 *   5. When >1 known instances exist with no valid binding or config match -> `ambiguous`
 *      (blocks persistence writes while preserving read-only visibility).
 */
export function resolveActiveProxyInstance(params: {
  explicitInstanceId?: string | null;
  managementPluginInstanceId?: string | null;
  managementServerId?: string | null;
  collectorInstanceIds?: readonly string[];
  accountInstanceIds?: readonly string[];
}): ProxyInstanceResolution {
  const knownInstances = Array.from(
    new Set(
      [...(params.collectorInstanceIds ?? []), ...(params.accountInstanceIds ?? [])]
        .map((id) => (id ?? '').trim())
        .filter(Boolean)
    )
  ).sort();

  const fromPlugin = (params.managementPluginInstanceId ?? '').trim();
  const serverId = (params.managementServerId ?? '').trim();
  const explicit = (params.explicitInstanceId ?? '').trim();

  const candidates = Array.from(
    new Set([...knownInstances, ...(fromPlugin ? [fromPlugin] : [])])
  ).sort();

  if (explicit) {
    // A01: Authoritative connected proxy plugin config overrides/flags a conflicting saved binding.
    if (fromPlugin && explicit !== fromPlugin) {
      const alsoMissing = knownInstances.length > 0 && !knownInstances.includes(explicit);
      return {
        status: 'binding_conflict',
        instanceId: '',
        source: 'conflicting_explicit_binding',
        candidates,
        invalidBindingId: explicit,
        suggestedInstanceId: fromPlugin,
        reason: alsoMissing
          ? `Saved proxy binding "${explicit}" is no longer among known instances (${candidates.join(', ')}) and conflicts with the connected proxy's authoritative plugin instance "${fromPlugin}". Clear or update the binding before persisting quota snapshots.`
          : `Saved proxy binding "${explicit}" conflicts with the connected proxy's authoritative plugin instance "${fromPlugin}". Clear or update the binding before persisting quota snapshots.`,
      };
    }

    // A01: Saved binding that no longer exists among known Analytics candidates is stale.
    if (!fromPlugin && knownInstances.length > 0 && !knownInstances.includes(explicit)) {
      const suggested =
        serverId && knownInstances.includes(serverId)
          ? serverId
          : knownInstances.length === 1
          ? knownInstances[0]
          : undefined;
      return {
        status: 'stale_binding',
        instanceId: '',
        source: 'stale_explicit_binding',
        candidates,
        invalidBindingId: explicit,
        suggestedInstanceId: suggested,
        reason: `Saved proxy binding "${explicit}" does not match any known proxy instance (${knownInstances.join(', ')}). Clear or update the binding before persisting quota snapshots.`,
      };
    }

    return {
      status: 'resolved',
      instanceId: explicit,
      source: 'explicit_binding',
      candidates,
    };
  }

  if (fromPlugin) {
    return {
      status: 'resolved',
      instanceId: fromPlugin,
      source: 'management_config',
      candidates,
    };
  }

  if (serverId && knownInstances.includes(serverId)) {
    return {
      status: 'resolved',
      instanceId: serverId,
      source: 'server_id',
      candidates,
    };
  }

  if (knownInstances.length === 1) {
    return {
      status: 'resolved',
      instanceId: knownInstances[0],
      source: 'single_known_instance',
      candidates,
    };
  }

  if (knownInstances.length > 1) {
    return {
      status: 'ambiguous',
      instanceId: '',
      source: 'ambiguous_multiple',
      candidates,
      reason: `Multiple proxy instances (${knownInstances.join(', ')}) report to Analytics. Bind this management connection to a specific proxy instance before persisting quota snapshots.`,
    };
  }

  return {
    status: 'resolved',
    instanceId: serverId || 'local-management',
    source: 'local_only',
    candidates: [],
  };
}

/**
 * Single canonical account key shared across stored snapshots, live refresh
 * snapshots, credential inventory, refresh results, coordinator cache, and
 * fleet quota rows (Q01).
 *
 * - Canonical persisted accounts always use `acct:<upstream_account_id>`.
 * - Unregistered/idle credentials always use `cred:<instance>:<provider>:<discriminator>`
 *   where `<discriminator>` is the exact stable identifier (auth_id -> auth_index ->
 *   account_id -> file_name; NEVER email or display label).
 */
export function computeCanonicalAccountKey(input: {
  upstreamAccountId?: string | null;
  proxyInstanceId?: string | null;
  providerId?: string | null;
  authId?: string | null;
  authIndex?: string | null;
  accountId?: string | null;
  fileName?: string | null;
  reconciledMap?: ReadonlyMap<string, string>;
}): string {
  const upstreamId = (input.upstreamAccountId ?? '').trim();
  if (upstreamId) {
    return `acct:${upstreamId}`;
  }
  const inst = (input.proxyInstanceId ?? '').trim() || '_';
  const prov = (input.providerId ?? '').trim().toLowerCase() || 'unknown';
  const disc =
    (input.authId ?? '').trim() ||
    (input.authIndex ?? '').trim() ||
    (input.accountId ?? '').trim() ||
    (input.fileName ?? '').trim() ||
    'unknown';
  const tempKey = `cred:${inst}:${prov}:${disc}`;
  const reconciled = input.reconciledMap?.get(tempKey);
  if (reconciled) {
    return reconciled.startsWith('acct:') ? reconciled : `acct:${reconciled}`;
  }
  return tempKey;
}

export interface ManagementCredentialFile {
  name: string;
  id?: string;
  auth_id?: string;
  auth_index?: string;
  authIndex?: string;
  type?: string;
  provider?: string;
  email?: string;
  label?: string;
  disabled?: boolean;
  runtime_only?: boolean;
  runtimeOnly?: boolean;
  account_id?: string;
  accountId?: string;
  chatgpt_account_id?: string;
  chatgptAccountId?: string;
  project_id?: string;
  projectId?: string;
  plan_type?: string;
  planType?: string;
  id_token?: unknown;
  metadata?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ApiCallNormalizedResponse {
  statusCode: number;
  header: Record<string, string[]>;
  bodyText: string;
  body: unknown;
}

export interface CredentialQuotaRefreshResult {
  credentialKey: string;
  credentialName: string;
  providerId: SupportedQuotaProvider;
  proxyInstanceId: string;
  identityStatus: CredentialIdentityStatus;
  upstreamAccountId: string;
  subscriptionId: string;
  accountLabel: string;
  status: 'ok' | 'error' | 'skipped';
  outcome: QuotaRefreshOutcome;
  planType?: string | null;
  /** Merged display snapshots (new valid windows + preserved prior valid windows). */
  snapshots: QuotaSnapshotDTO[];
  /** Newly fetched valid snapshots eligible for backend persistence. */
  freshSnapshots: QuotaSnapshotDTO[];
  observedAtMs: number | null;
  lastGoodObservedAtMs: number | null;
  fromCache?: boolean;
  error?: string;
  errorStatus?: number;
}

export interface QuotaRefreshOptions {
  /** Active proxy instance ID for strict multi-instance account isolation (P1.1). */
  proxyInstanceId?: string;
  /** Force bypass of TTL cache. */
  force?: boolean;
  /** Maximum concurrent provider calls (default: 3). */
  concurrency?: number;
  /** Per-request timeout in ms (default: 12000). */
  timeoutMs?: number;
  /** Max retries for transient 429/5xx/network errors (default: 2). */
  maxRetries?: number;
  /** Base backoff delay in ms (default: 400). */
  baseBackoffMs?: number;
  /** Cache TTL in ms (default: 60000). */
  cacheTtlMs?: number;
  /**
   * Explicit opt-in to download raw credential JSON solely to extract a missing
   * Antigravity project_id (09.3). Defaults to false so Refresh All never silently
   * downloads sensitive credential files.
   */
  allowRawCredentialFallback?: boolean;
  /** Optional explicit per-credential project_id overrides supplied by operator. */
  projectIdOverrides?: Readonly<Record<string, string>>;
  /** Clock function for deterministic testing. */
  now?: () => number;
  /** Sleep function for deterministic testing. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional abort signal. */
  signal?: AbortSignal;
}

export type ProxyApiCaller = Pick<ManagementApiAdapter, 'proxyApiCall'> & {
  downloadCredentialText?: (name: string, signal?: AbortSignal) => Promise<string>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function asTrimmedString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t || null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseFractionOrPercent(v: unknown): number | null {
  const num = asFiniteNumber(v);
  if (num !== null) return num;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.endsWith('%')) {
      const n = Number(t.slice(0, -1));
      return Number.isFinite(n) ? n / 100 : null;
    }
  }
  return null;
}

function roundPct(v: number): number {
  const clamped = Math.max(0, Math.min(100, v));
  return Math.round(clamped * 100) / 100;
}

function windowDedupKey(s: Pick<QuotaSnapshotDTO, 'window_kind' | 'unit_label' | 'model_scope'>): string {
  return `${s.window_kind}|${s.unit_label || 'percent'}|${s.model_scope || '*'}`;
}

function isSnapshotValidReading(s: QuotaSnapshotDTO): boolean {
  return (
    (typeof s.utilization_pct === 'number' &&
      Number.isFinite(s.utilization_pct) &&
      s.utilization_pct >= 0 &&
      s.utilization_pct <= 100) ||
    (typeof s.remaining_units === 'number' && Number.isFinite(s.remaining_units))
  );
}

export function parseResetInstantMs(candidates: readonly unknown[], nowMs: number): number | null {
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (!trimmed) continue;
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && num > 0) {
          return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
        }
      }
      const truncated = trimmed.replace(/(\.\d{6})\d+/, '$1');
      const ms = new Date(truncated).getTime();
      if (Number.isFinite(ms) && ms > 0) return ms;
    } else if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      return c < 1e11 ? Math.round(c * 1000) : Math.round(c);
    }
  }
  void nowMs;
  return null;
}

export function parseResetOffsetSecondsMs(value: unknown, nowMs: number): number | null {
  const sec = asFiniteNumber(value);
  if (sec === null || sec <= 0) return null;
  return Math.round(nowMs + sec * 1000);
}

export function normalizeApiCallResponse(raw: Record<string, unknown>): ApiCallNormalizedResponse {
  const statusCode = Number(raw?.status_code ?? raw?.statusCode ?? 0);
  const header = (isRecord(raw?.header) ? raw.header : {}) as Record<string, string[]>;
  const rawBody = raw?.body;
  let bodyText = '';
  let body: unknown = null;
  if (typeof rawBody === 'string') {
    bodyText = rawBody;
    const t = rawBody.trim();
    if (t) {
      try {
        body = JSON.parse(t);
      } catch {
        body = rawBody;
      }
    }
  } else if (rawBody !== undefined && rawBody !== null) {
    body = rawBody;
    try {
      bodyText = JSON.stringify(rawBody);
    } catch {
      bodyText = String(rawBody);
    }
  }
  return { statusCode, header, bodyText, body };
}

function getApiCallError(res: ApiCallNormalizedResponse): string {
  if (isRecord(res.body)) {
    const err = res.body.error;
    if (isRecord(err) && typeof err.message === 'string' && err.message.trim()) {
      return `HTTP ${res.statusCode}: ${err.message.trim()}`;
    }
    if (typeof err === 'string' && err.trim()) {
      return `HTTP ${res.statusCode}: ${err.trim()}`;
    }
    if (typeof res.body.message === 'string' && res.body.message.trim()) {
      return `HTTP ${res.statusCode}: ${res.body.message.trim()}`;
    }
  }
  return res.statusCode ? `HTTP ${res.statusCode}` : 'Upstream quota request failed';
}

export function detectQuotaProvider(file: ManagementCredentialFile): SupportedQuotaProvider | null {
  const raw = (asTrimmedString(file.type) ?? asTrimmedString(file.provider) ?? '').toLowerCase();
  if (raw === 'claude' || raw === 'anthropic') return 'claude';
  if (raw === 'codex' || raw === 'openai-codex') return 'codex';
  if (raw === 'antigravity' || raw === 'google-antigravity') return 'antigravity';
  return null;
}

export function normalizeAuthIndex(file: ManagementCredentialFile): string | null {
  return asTrimmedString(file.auth_index ?? file.authIndex);
}

function decodeBase64Url(input: string): string | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    if (typeof globalThis.atob === 'function') return globalThis.atob(padded);
  } catch {
    return null;
  }
  return null;
}

function extractJwtClaim(tokenLike: unknown, claim: string): string | null {
  if (isRecord(tokenLike)) {
    return asTrimmedString(tokenLike[claim]);
  }
  if (typeof tokenLike !== 'string') return null;
  const trimmed = tokenLike.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) return asTrimmedString(parsed[claim]);
  } catch {
    // try JWT
  }
  const parts = trimmed.split('.');
  if (parts.length < 2) return null;
  const decoded = decodeBase64Url(parts[1]);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded);
    if (!isRecord(parsed)) return null;
    const direct = asTrimmedString(parsed[claim]);
    if (direct) return direct;
    const nested = parsed['https://api.openai.com/auth'];
    if (isRecord(nested)) return asTrimmedString(nested[claim]);
  } catch {
    return null;
  }
  return null;
}

export function resolveCodexAccountId(file: ManagementCredentialFile): string | null {
  const meta = isRecord(file.metadata) ? file.metadata : null;
  const attrs = isRecord(file.attributes) ? file.attributes : null;
  const candidates = [
    file.chatgpt_account_id,
    file.chatgptAccountId,
    file.account_id,
    file.accountId,
    meta?.chatgpt_account_id,
    meta?.chatgptAccountId,
    attrs?.chatgpt_account_id,
    attrs?.chatgptAccountId,
  ];
  for (const c of candidates) {
    const v = asTrimmedString(c);
    if (v) return v;
  }
  for (const tok of [file.id_token, meta?.id_token, attrs?.id_token]) {
    const v = extractJwtClaim(tok, 'chatgpt_account_id') ?? extractJwtClaim(tok, 'chatgptAccountId');
    if (v) return v;
  }
  return null;
}

export function resolveAntigravityProjectIdSync(file: ManagementCredentialFile): string | null {
  const meta = isRecord(file.metadata) ? file.metadata : null;
  const attrs = isRecord(file.attributes) ? file.attributes : null;
  const candidates = [
    file.project_id,
    file.projectId,
    meta?.project_id,
    meta?.projectId,
    attrs?.project_id,
    attrs?.projectId,
    attrs?.gemini_virtual_project,
  ];
  for (const c of candidates) {
    const v = asTrimmedString(c);
    if (v) return v;
  }
  return null;
}

async function resolveAntigravityProjectId(
  file: ManagementCredentialFile,
  caller: ProxyApiCaller,
  options?: { allowRawCredentialFallback?: boolean; projectIdOverrides?: Readonly<Record<string, string>>; signal?: AbortSignal }
): Promise<string | null> {
  const override = asTrimmedString(options?.projectIdOverrides?.[file.name]);
  if (override) return override;
  const direct = resolveAntigravityProjectIdSync(file);
  if (direct) return direct;
  // 09.3: Never implicitly download raw credential files unless explicitly opted in.
  if (options?.allowRawCredentialFallback !== true) return null;
  if (!caller.downloadCredentialText || !file.name) return null;
  try {
    const text = await caller.downloadCredentialText(file.name, options.signal);
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    const top = asTrimmedString(parsed.project_id ?? parsed.projectId);
    if (top) return top;
    const installed = isRecord(parsed.installed) ? parsed.installed : null;
    const web = isRecord(parsed.web) ? parsed.web : null;
    return (
      asTrimmedString(installed?.project_id ?? installed?.projectId) ??
      asTrimmedString(web?.project_id ?? web?.projectId)
    );
  } catch {
    return null;
  }
}

export interface ResolvedCredentialIdentity {
  identityStatus: CredentialIdentityStatus;
  ambiguityReason?: string;
  proxyInstanceId: string;
  credentialKey: string;
  /** Canonical Analytics upstream_account_id when matched; empty string when idle_unregistered or ambiguous. */
  upstreamAccountId: string;
  /** Stable client-side grouping key (works even in Management-only mode). */
  localAccountKey: string;
  subscriptionId: string;
  accountLabel: string;
  authId: string;
  authIndex: string;
  accountId: string;
}

/**
 * Resolves a management credential file to an existing Analytics upstream account
 * strictly within the active proxy instance and provider (P1.1).
 *
 * Strict matching rules:
 *   - Filter by exact provider_id AND exact proxy_instance_id (when supplied).
 *   - ZERO substring matching and ZERO email-only matching.
 *   - Precedence: exact auth_id -> exact auth_index -> exact provider account_id -> exact filename.
 *   - If >1 account matches any step, returns `identityStatus: 'ambiguous'` explicitly.
 */
export function resolveCredentialIdentity(
  file: ManagementCredentialFile,
  providerId: SupportedQuotaProvider,
  upstreamAccounts: readonly UpstreamAccountDTO[],
  proxyInstanceId = ''
): ResolvedCredentialIdentity {
  const authId = asTrimmedString(file.auth_id ?? file.id) ?? '';
  const authIndex = normalizeAuthIndex(file) ?? '';
  const accountId =
    providerId === 'codex'
      ? resolveCodexAccountId(file) ?? ''
      : providerId === 'antigravity'
      ? resolveAntigravityProjectIdSync(file) ?? ''
      : asTrimmedString(file.account_id ?? file.accountId) ?? '';
  const fileName = asTrimmedString(file.name) ?? '';
  const email = asTrimmedString(file.email) ?? '';
  const friendlyBase = fileName.replace(/\.json$/i, '');
  const accountLabel =
    asTrimmedString(file.label) ??
    (email && accountId
      ? `${email} (${accountId.slice(0, 8)})`
      : email || friendlyBase || authIndex || 'Unknown account');

  const instFilter = proxyInstanceId.trim();
  const candidates = upstreamAccounts.filter((a) => {
    if (a.provider_id.toLowerCase() !== providerId) return false;
    if (instFilter && a.proxy_instance_id !== instFilter) return false;
    return true;
  });

  const tempCredentialKey = computeCanonicalAccountKey({
    proxyInstanceId: instFilter,
    providerId,
    authId,
    authIndex,
    accountId,
    fileName,
  });

  const tryExactStep = (
    stepName: string,
    predicate: (a: UpstreamAccountDTO) => boolean
  ): { match?: UpstreamAccountDTO; ambiguous?: string } | null => {
    const hits = candidates.filter(predicate);
    if (hits.length === 1) return { match: hits[0] };
    if (hits.length > 1) {
      return {
        ambiguous: `Ambiguous ${providerId} credential match on ${stepName} (${hits.length} upstream accounts: ${hits.map((h) => h.id).join(', ')})`,
      };
    }
    return null;
  };

  let resolved: { match?: UpstreamAccountDTO; ambiguous?: string } | null = null;
  if (authId) {
    resolved = tryExactStep('auth_id', (a) => Boolean(a.auth_id) && a.auth_id === authId);
  }
  if (!resolved && authIndex) {
    resolved = tryExactStep('auth_index', (a) => Boolean(a.auth_index) && a.auth_index === authIndex);
  }
  if (!resolved && accountId) {
    resolved = tryExactStep('account_id', (a) => Boolean(a.auth_id) && a.auth_id === accountId);
  }
  if (!resolved && fileName) {
    resolved = tryExactStep(
      'file_name',
      (a) => a.auth_id === fileName || a.account_label === fileName || a.account_label === friendlyBase
    );
  }

  if (resolved?.ambiguous) {
    return {
      identityStatus: 'ambiguous',
      ambiguityReason: resolved.ambiguous,
      proxyInstanceId: instFilter,
      credentialKey: tempCredentialKey,
      upstreamAccountId: '',
      localAccountKey: tempCredentialKey,
      subscriptionId: '',
      accountLabel,
      authId: authId || fileName,
      authIndex,
      accountId,
    };
  }

  if (resolved?.match) {
    const m = resolved.match;
    return {
      identityStatus: 'matched',
      proxyInstanceId: m.proxy_instance_id || instFilter,
      credentialKey: tempCredentialKey,
      upstreamAccountId: m.id,
      localAccountKey: computeCanonicalAccountKey({ upstreamAccountId: m.id }),
      subscriptionId: m.active_subscription_id ?? '',
      accountLabel: m.account_label || accountLabel,
      authId: m.auth_id || authId || fileName,
      authIndex: m.auth_index || authIndex,
      accountId,
    };
  }

  return {
    identityStatus: 'idle_unregistered',
    proxyInstanceId: instFilter,
    credentialKey: tempCredentialKey,
    upstreamAccountId: '',
    localAccountKey: tempCredentialKey,
    subscriptionId: '',
    accountLabel,
    authId: authId || fileName,
    authIndex,
    accountId,
  };
}

/* ============================================================================
 * Pure Provider Payload Parsers (Codex, Claude, Antigravity)
 * ========================================================================== */

interface BaseSnapshotMeta {
  proxyInstanceId?: string;
  upstreamAccountId: string;
  subscriptionId: string;
  providerId: SupportedQuotaProvider;
  accountLabel: string;
  authId: string;
  authIndex: string;
  accountId?: string;
  observedAtMs: number;
  planType?: string | null;
}

/**
 * Strictly classifies Codex window duration from returned `limit_window_seconds` (P1.3).
 * Never assumes primary=5h or secondary=7d when duration is omitted!
 */
function classifyCodexWindowDuration(
  seconds: number | null
): { windowKind: string; windowSeconds: number | null } {
  if (seconds !== null && seconds > 0) {
    if (seconds === FIVE_HOUR_SECONDS) {
      return { windowKind: 'rolling_5h', windowSeconds: seconds };
    }
    if (seconds === SEVEN_DAY_SECONDS) {
      return { windowKind: 'rolling_7d', windowSeconds: seconds };
    }
    if (seconds >= MIN_MONTH_SECONDS && seconds <= MAX_MONTH_SECONDS) {
      return { windowKind: 'rolling_monthly', windowSeconds: seconds };
    }
    const hours = Math.round(seconds / 3600);
    return {
      windowKind: hours > 0 ? `rolling_${hours}h` : `rolling_${Math.round(seconds)}s`,
      windowSeconds: seconds,
    };
  }
  return { windowKind: 'unknown_window', windowSeconds: null };
}

/**
 * Pure Codex parser modeled on Management Center v1.29.9 `codex/data.ts`.
 *
 * - Classifies windows strictly by `limit_window_seconds` (18000 -> 5h, 604800 -> 7d,
 *   28..31 days -> monthly; absent duration -> `unknown_window`).
 * - NEVER infers 100% consumption from a group-level `limit_reached`/`allowed=false` flag
 *   when individual window `used_percent` is missing (P1.3).
 * - Preserves independent `code_review_rate_limit` and `additional_rate_limits` pools.
 * - NEVER infers a monthly allowance from `plan_type` (e.g. "team") or invoice/renewal dates.
 */
export function parseCodexQuotaSnapshots(
  payload: unknown,
  meta: BaseSnapshotMeta
): { snapshots: QuotaSnapshotDTO[]; planType: string | null } {
  if (!isRecord(payload)) return { snapshots: [], planType: meta.planType ?? null };
  const planType =
    asTrimmedString(payload.plan_type ?? payload.planType)?.toLowerCase() ?? meta.planType ?? null;
  const snapshots: QuotaSnapshotDTO[] = [];

  const extractGroup = (rateInfo: unknown, modelScope: string) => {
    if (!isRecord(rateInfo)) return;
    const primary = isRecord(rateInfo.primary_window ?? rateInfo.primaryWindow)
      ? ((rateInfo.primary_window ?? rateInfo.primaryWindow) as Record<string, unknown>)
      : null;
    const secondary = isRecord(rateInfo.secondary_window ?? rateInfo.secondaryWindow)
      ? ((rateInfo.secondary_window ?? rateInfo.secondaryWindow) as Record<string, unknown>)
      : null;

    const rawList: Array<{ win: Record<string, unknown>; slot: 'primary' | 'secondary' }> = [];
    if (primary) rawList.push({ win: primary, slot: 'primary' });
    if (secondary) rawList.push({ win: secondary, slot: 'secondary' });

    const seenKinds = new Set<string>();
    for (const { win, slot } of rawList) {
      const winSec = asFiniteNumber(win.limit_window_seconds ?? win.limitWindowSeconds);
      const classified = classifyCodexWindowDuration(winSec);

      let kind = classified.windowKind;
      if (seenKinds.has(kind)) {
        kind = `${kind}_${slot}`;
      }
      seenKinds.add(kind);

      const resetAtMs =
        parseResetInstantMs([win.reset_at, win.resetAt], meta.observedAtMs) ??
        parseResetOffsetSecondsMs(
          win.reset_after_seconds ?? win.resetAfterSeconds,
          meta.observedAtMs
        );

      const usedRaw = asFiniteNumber(win.used_percent ?? win.usedPercent);
      const validUsed =
        usedRaw !== null && usedRaw >= 0 && usedRaw <= 100 ? roundPct(usedRaw) : null;
      const remainingPct = validUsed !== null ? roundPct(100 - validUsed) : null;

      snapshots.push({
        proxy_instance_id: meta.proxyInstanceId || undefined,
        upstream_account_id: meta.upstreamAccountId,
        subscription_id: meta.subscriptionId || undefined,
        provider_id: meta.providerId,
        account_label: meta.accountLabel,
        account_id: meta.accountId || undefined,
        auth_id: meta.authId,
        auth_index: meta.authIndex,
        observed_at_ms: meta.observedAtMs,
        window_kind: kind,
        model_scope: modelScope,
        provenance: 'provider_reported',
        utilization_pct: validUsed,
        remaining_pct: remainingPct,
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: resetAtMs,
        rate_limited: validUsed !== null && validUsed >= 100,
        window_status:
          validUsed === null ? 'unknown' : validUsed >= 100 ? 'rejected' : 'allowed',
        plan_type: planType ?? undefined,
        window_seconds: classified.windowSeconds,
      });
    }
  };

  extractGroup(payload.rate_limit ?? payload.rateLimit, '*');
  extractGroup(payload.code_review_rate_limit ?? payload.codeReviewRateLimit, 'code-review');

  const additional = payload.additional_rate_limits ?? payload.additionalRateLimits;
  if (Array.isArray(additional)) {
    additional.forEach((item, idx) => {
      if (!isRecord(item)) return;
      const scope =
        asTrimmedString(item.limit_name ?? item.limitName) ??
        asTrimmedString(item.metered_feature ?? item.meteredFeature) ??
        `pool-${idx + 1}`;
      extractGroup(item.rate_limit ?? item.rateLimit, scope);
    });
  }

  return { snapshots, planType };
}

const CLAUDE_API_WINDOWS: ReadonlyArray<{
  key: string;
  windowKind: string;
  modelScope: string;
  windowSeconds: number;
}> = [
  { key: 'five_hour', windowKind: 'rolling_5h', modelScope: '*', windowSeconds: FIVE_HOUR_SECONDS },
  { key: 'seven_day', windowKind: 'rolling_7d', modelScope: '*', windowSeconds: SEVEN_DAY_SECONDS },
  { key: 'seven_day_opus', windowKind: 'rolling_7d', modelScope: 'opus', windowSeconds: SEVEN_DAY_SECONDS },
  { key: 'seven_day_sonnet', windowKind: 'rolling_7d', modelScope: 'sonnet', windowSeconds: SEVEN_DAY_SECONDS },
  { key: 'seven_day_oauth_apps', windowKind: 'rolling_7d', modelScope: 'oauth_apps', windowSeconds: SEVEN_DAY_SECONDS },
  { key: 'seven_day_cowork', windowKind: 'rolling_7d', modelScope: 'cowork', windowSeconds: SEVEN_DAY_SECONDS },
];

export function resolveClaudePlanFromProfile(profile: unknown): string | null {
  if (!isRecord(profile)) return null;
  const org = isRecord(profile.organization) ? profile.organization : null;
  const acct = isRecord(profile.account) ? profile.account : null;
  const orgType = asTrimmedString(org?.organization_type)?.toLowerCase();
  const subStatus = asTrimmedString(org?.subscription_status)?.toLowerCase();
  if (orgType === 'claude_team' && subStatus === 'active') return 'team';
  const tier = asTrimmedString(org?.rate_limit_tier ?? org?.rateLimitTier)?.toLowerCase() ?? '';
  if (tier.endsWith('claude_max_20x')) return 'max_20x';
  if (tier.endsWith('claude_max_5x')) return 'max_5x';
  if (acct?.has_claude_max === true) return 'max';
  if (acct?.has_claude_pro === true) return 'pro';
  if (acct?.has_claude_max === false && acct?.has_claude_pro === false) return 'free';
  return null;
}

export function parseClaudeQuotaSnapshots(
  payload: unknown,
  meta: BaseSnapshotMeta
): QuotaSnapshotDTO[] {
  if (!isRecord(payload)) return [];
  const snapshots: QuotaSnapshotDTO[] = [];

  for (const def of CLAUDE_API_WINDOWS) {
    const win = payload[def.key];
    if (!isRecord(win) || !('utilization' in win)) continue;
    const rawUtil = asFiniteNumber(win.utilization);
    const validUtil = rawUtil !== null && rawUtil >= 0 && rawUtil <= 100 ? roundPct(rawUtil) : null;
    const remainingPct = validUtil !== null ? roundPct(100 - validUtil) : null;
    const resetsAtMs = parseResetInstantMs([win.resets_at, win.resetsAt], meta.observedAtMs);

    snapshots.push({
      proxy_instance_id: meta.proxyInstanceId || undefined,
      upstream_account_id: meta.upstreamAccountId,
      subscription_id: meta.subscriptionId || undefined,
      provider_id: meta.providerId,
      account_label: meta.accountLabel,
      account_id: meta.accountId || undefined,
      auth_id: meta.authId,
      auth_index: meta.authIndex,
      observed_at_ms: meta.observedAtMs,
      window_kind: def.windowKind,
      model_scope: def.modelScope,
      provenance: 'provider_reported',
      utilization_pct: validUtil,
      remaining_pct: remainingPct,
      remaining_units: null,
      limit_units: null,
      unit_label: 'percent',
      resets_at_ms: resetsAtMs,
      rate_limited: validUtil !== null && validUtil >= 100,
      window_status:
        validUtil === null ? 'unknown' : validUtil >= 100 ? 'rejected' : 'allowed',
      plan_type: meta.planType ?? undefined,
      window_seconds: def.windowSeconds,
    });
  }

  if (Array.isArray(payload.limits)) {
    for (const lim of payload.limits) {
      if (!isRecord(lim)) continue;
      const kind = asTrimmedString(lim.kind)?.toLowerCase();
      const scopeObj = isRecord(lim.scope) ? lim.scope : null;
      const modelObj = isRecord(scopeObj?.model) ? scopeObj.model : null;
      const displayName = asTrimmedString(modelObj?.display_name ?? modelObj?.name);
      const pct = asFiniteNumber(lim.percent);
      if (kind !== 'weekly_scoped' || !displayName || pct === null || pct < 0 || pct > 100) continue;
      const util = roundPct(pct);
      snapshots.push({
        proxy_instance_id: meta.proxyInstanceId || undefined,
        upstream_account_id: meta.upstreamAccountId,
        subscription_id: meta.subscriptionId || undefined,
        provider_id: meta.providerId,
        account_label: meta.accountLabel,
        account_id: meta.accountId || undefined,
        auth_id: meta.authId,
        auth_index: meta.authIndex,
        observed_at_ms: meta.observedAtMs,
        window_kind: 'rolling_7d',
        model_scope: displayName.toLowerCase(),
        provenance: 'provider_reported',
        utilization_pct: util,
        remaining_pct: roundPct(100 - util),
        remaining_units: null,
        limit_units: null,
        unit_label: 'percent',
        resets_at_ms: parseResetInstantMs([lim.resets_at, lim.resetsAt], meta.observedAtMs),
        rate_limited: util >= 100,
        window_status: util >= 100 ? 'rejected' : 'allowed',
        plan_type: meta.planType ?? undefined,
        window_seconds: SEVEN_DAY_SECONDS,
      });
    }
  }

  return snapshots;
}

export function parseAntigravityQuotaSnapshots(
  payloads: readonly unknown[],
  meta: BaseSnapshotMeta
): QuotaSnapshotDTO[] {
  const seenKeys = new Set<string>();
  const snapshots: QuotaSnapshotDTO[] = [];

  for (const payload of payloads) {
    if (!isRecord(payload) || !Array.isArray(payload.groups)) continue;
    payload.groups.forEach((group, gIdx) => {
      if (!isRecord(group) || !Array.isArray(group.buckets)) return;
      const groupName =
        asTrimmedString(group.displayName ?? group.display_name) ?? `Group ${gIdx + 1}`;

      group.buckets.forEach((bucket, bIdx) => {
        if (!isRecord(bucket)) return;
        const rawRemaining = parseFractionOrPercent(
          bucket.remainingFraction ?? bucket.remaining_fraction
        );
        if (rawRemaining === null || rawRemaining < 0 || rawRemaining > 1) return;

        const rawWindow = (asTrimmedString(bucket.window) ?? '').toLowerCase();
        let windowKind = 'provider_pool';
        let windowSeconds: number | null = null;
        if (rawWindow === '5h' || rawWindow === 'five-hour' || rawWindow === 'five_hour') {
          windowKind = 'rolling_5h';
          windowSeconds = FIVE_HOUR_SECONDS;
        } else if (rawWindow === 'weekly' || rawWindow === 'week') {
          windowKind = 'rolling_7d';
          windowSeconds = SEVEN_DAY_SECONDS;
        } else if (rawWindow === 'monthly' || rawWindow === 'month') {
          windowKind = 'rolling_monthly';
          windowSeconds = 30 * 24 * 3600;
        }

        const bucketName =
          asTrimmedString(bucket.displayName ?? bucket.display_name) ??
          asTrimmedString(bucket.bucketId ?? bucket.bucket_id) ??
          `bucket-${bIdx + 1}`;
        const modelScope =
          bucketName.toLowerCase() === groupName.toLowerCase()
            ? groupName
            : `${groupName} · ${bucketName}`;

        const dedupKey = `${windowKind}|${modelScope.toLowerCase()}`;
        if (seenKeys.has(dedupKey)) return;
        seenKeys.add(dedupKey);

        const remainingPct = roundPct(rawRemaining * 100);
        const utilizationPct = roundPct(100 - remainingPct);
        const resetsAtMs = parseResetInstantMs(
          [bucket.resetTime, bucket.reset_time],
          meta.observedAtMs
        );

        snapshots.push({
          proxy_instance_id: meta.proxyInstanceId || undefined,
          upstream_account_id: meta.upstreamAccountId,
          subscription_id: meta.subscriptionId || undefined,
          provider_id: meta.providerId,
          account_label: meta.accountLabel,
          account_id: meta.accountId || undefined,
          auth_id: meta.authId,
          auth_index: meta.authIndex,
          observed_at_ms: meta.observedAtMs,
          window_kind: windowKind,
          model_scope: modelScope,
          provenance: 'provider_reported',
          utilization_pct: utilizationPct,
          remaining_pct: remainingPct,
          remaining_units: null,
          limit_units: null,
          unit_label: 'percent',
          resets_at_ms: resetsAtMs,
          rate_limited: remainingPct <= 0,
          window_status: remainingPct <= 0 ? 'rejected' : 'allowed',
          plan_type: meta.planType ?? undefined,
          window_seconds: windowSeconds,
        });
      });
    });
  }

  return snapshots;
}

/* ============================================================================
 * Bounded Retry + Timeout + Per-Window Preservation Cache Coordinator (P1.4)
 * ========================================================================== */

function isRetryableStatus(status?: number): boolean {
  if (!status) return true;
  return status === 408 || status === 429 || status >= 500;
}

async function callWithTimeoutAndRetry(
  caller: ProxyApiCaller,
  payload: Record<string, unknown>,
  opts: Required<Pick<QuotaRefreshOptions, 'timeoutMs' | 'maxRetries' | 'baseBackoffMs' | 'sleep'>>,
  signal?: AbortSignal
): Promise<ApiCallNormalizedResponse> {
  let attempt = 0;
  let lastErr: Error | null = null;
  let lastRes: ApiCallNormalizedResponse | null = null;

  while (attempt <= opts.maxRetries) {
    if (signal?.aborted) {
      throw new Error('Quota refresh cancelled');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const raw = await caller.proxyApiCall(payload, controller.signal);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
      const norm = normalizeApiCallResponse(raw);
      if (norm.statusCode >= 200 && norm.statusCode < 300) {
        return norm;
      }
      lastRes = norm;
      if (!isRetryableStatus(norm.statusCode) || attempt >= opts.maxRetries) {
        return norm;
      }
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
      if (signal?.aborted) {
        throw new Error('Quota refresh cancelled');
      }
      const isTimeout =
        err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
      lastErr = isTimeout
        ? new Error(`Request timed out after ${opts.timeoutMs}ms`)
        : err instanceof Error
        ? err
        : new Error(String(err));
      if (attempt >= opts.maxRetries) {
        throw lastErr;
      }
    }

    const delay = opts.baseBackoffMs * Math.pow(2, attempt);
    attempt += 1;
    await opts.sleep(delay);
  }

  if (lastRes) return lastRes;
  throw lastErr ?? new Error('Quota refresh failed');
}

interface AccountWindowCache {
  lastSuccessMs: number | null;
  planType?: string | null;
  /** Per-window latest valid observations keyed by windowDedupKey(snapshot). */
  windows: Map<string, QuotaSnapshotDTO>;
}

export class QuotaRefreshCoordinator {
  private readonly cache = new Map<string, AccountWindowCache>();
  /** Maps temporary credential keys (`cred:...`) to canonical account keys (`acct:...`) after persistence (Q01). */
  private readonly reconciledKeys = new Map<string, string>();

  private resolveCacheKey(rawKey: string): string {
    return this.reconciledKeys.get(rawKey) ?? rawKey;
  }

  private getOrCreateCache(key: string): AccountWindowCache {
    const resolved = this.resolveCacheKey(key);
    let entry = this.cache.get(resolved);
    if (!entry) {
      entry = { lastSuccessMs: null, planType: null, windows: new Map() };
      this.cache.set(resolved, entry);
    }
    return entry;
  }

  /**
   * Reconciles a temporary credential key with its canonical Analytics
   * `upstream_account_id` immediately after persistence, merging cached windows
   * without leaving duplicate cache entries (Q01).
   */
  public reconcileAccountId(tempKey: string, canonicalAccountId: string): string {
    const canonKey = computeCanonicalAccountKey({ upstreamAccountId: canonicalAccountId });
    if (!tempKey || tempKey === canonKey) return canonKey;
    this.reconciledKeys.set(tempKey, canonKey);
    const oldEntry = this.cache.get(tempKey);
    if (oldEntry) {
      const target = this.getOrCreateCache(canonKey);
      for (const [wk, snap] of oldEntry.windows) {
        const updatedSnap: QuotaSnapshotDTO = {
          ...snap,
          upstream_account_id: canonicalAccountId,
        };
        const prev = target.windows.get(wk);
        if (!prev || updatedSnap.observed_at_ms >= prev.observed_at_ms) {
          target.windows.set(wk, updatedSnap);
        }
      }
      if (
        oldEntry.lastSuccessMs !== null &&
        (target.lastSuccessMs === null || oldEntry.lastSuccessMs > target.lastSuccessMs)
      ) {
        target.lastSuccessMs = oldEntry.lastSuccessMs;
      }
      if (!target.planType && oldEntry.planType) {
        target.planType = oldEntry.planType;
      }
      this.cache.delete(tempKey);
    }
    return canonKey;
  }

  public getReconciledMap(): ReadonlyMap<string, string> {
    return this.reconciledKeys;
  }

  public seedKnownSnapshots(snapshots: readonly QuotaSnapshotDTO[]): void {
    for (const s of snapshots) {
      if (!isSnapshotValidReading(s)) continue;
      const acctKey = computeCanonicalAccountKey({
        upstreamAccountId: s.upstream_account_id,
        proxyInstanceId: s.proxy_instance_id,
        providerId: s.provider_id,
        authId: s.auth_id,
        authIndex: s.auth_index,
        accountId: s.account_id,
        reconciledMap: this.reconciledKeys,
      });
      const entry = this.getOrCreateCache(acctKey);
      const wk = windowDedupKey(s);
      const prev = entry.windows.get(wk);
      if (!prev || s.observed_at_ms >= prev.observed_at_ms) {
        entry.windows.set(wk, s);
      }
      if (entry.lastSuccessMs === null || s.observed_at_ms > entry.lastSuccessMs) {
        entry.lastSuccessMs = s.observed_at_ms;
      }
      if (s.plan_type) entry.planType = s.plan_type;
    }
  }

  public clearCache(): void {
    this.cache.clear();
    this.reconciledKeys.clear();
  }

  public async refreshCredentials(
    caller: ProxyApiCaller,
    credentials: readonly ManagementCredentialFile[],
    upstreamAccounts: readonly UpstreamAccountDTO[],
    options: QuotaRefreshOptions = {}
  ): Promise<CredentialQuotaRefreshResult[]> {
    const nowFn = options.now ?? (() => Date.now());
    const sleepFn =
      options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
    const timeoutMs = options.timeoutMs ?? 12_000;
    const maxRetries = options.maxRetries ?? 2;
    const baseBackoffMs = options.baseBackoffMs ?? 400;
    const cacheTtlMs = options.cacheTtlMs ?? 60_000;
    const force = options.force === true;
    const proxyInstanceId = options.proxyInstanceId ?? '';

    const eligible = credentials
      .filter((c) => c.disabled !== true)
      .map((c) => ({ file: c, providerId: detectQuotaProvider(c) }))
      .filter(
        (x): x is { file: ManagementCredentialFile; providerId: SupportedQuotaProvider } =>
          x.providerId !== null
      );

    const results: CredentialQuotaRefreshResult[] = new Array(eligible.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < eligible.length) {
        const idx = cursor++;
        const { file, providerId } = eligible[idx];
        const identity = resolveCredentialIdentity(
          file,
          providerId,
          upstreamAccounts,
          proxyInstanceId
        );
        const reconciledKey = this.resolveCacheKey(identity.localAccountKey);
        const resolvedUpstreamId =
          identity.upstreamAccountId ||
          (reconciledKey.startsWith('acct:') ? reconciledKey.slice(5) : '');
        const cacheKey = reconciledKey;
        const cached = this.cache.get(cacheKey);
        const priorWindows = cached ? Array.from(cached.windows.values()) : [];
        const priorLastGoodMs = cached?.lastSuccessMs ?? null;

        if (identity.identityStatus === 'ambiguous') {
          results[idx] = {
            credentialKey: identity.credentialKey,
            credentialName: file.name,
            providerId,
            proxyInstanceId: identity.proxyInstanceId,
            identityStatus: 'ambiguous',
            upstreamAccountId: '',
            subscriptionId: '',
            accountLabel: identity.accountLabel,
            status: 'error',
            outcome: 'error',
            planType: cached?.planType ?? null,
            snapshots: priorWindows,
            freshSnapshots: [],
            observedAtMs: priorLastGoodMs,
            lastGoodObservedAtMs: priorLastGoodMs,
            error: identity.ambiguityReason ?? 'Ambiguous upstream account match',
          };
          continue;
        }

        const nowMs = nowFn();
        if (
          !force &&
          cached &&
          priorWindows.length > 0 &&
          priorLastGoodMs !== null &&
          nowMs - priorLastGoodMs < cacheTtlMs
        ) {
          results[idx] = {
            credentialKey: identity.credentialKey,
            credentialName: file.name,
            providerId,
            proxyInstanceId: identity.proxyInstanceId,
            identityStatus: identity.identityStatus,
            upstreamAccountId: identity.upstreamAccountId,
            subscriptionId: identity.subscriptionId,
            accountLabel: identity.accountLabel,
            status: 'ok',
            outcome: 'cached',
            planType: cached.planType,
            snapshots: priorWindows,
            freshSnapshots: [],
            observedAtMs: priorLastGoodMs,
            lastGoodObservedAtMs: priorLastGoodMs,
            fromCache: true,
          };
          continue;
        }

        const authIndex = normalizeAuthIndex(file);
        if (!authIndex) {
          results[idx] = {
            credentialKey: identity.credentialKey,
            credentialName: file.name,
            providerId,
            proxyInstanceId: identity.proxyInstanceId,
            identityStatus: identity.identityStatus,
            upstreamAccountId: identity.upstreamAccountId,
            subscriptionId: identity.subscriptionId,
            accountLabel: identity.accountLabel,
            status: 'error',
            outcome: 'error',
            planType: cached?.planType ?? null,
            snapshots: priorWindows,
            freshSnapshots: [],
            observedAtMs: priorLastGoodMs,
            lastGoodObservedAtMs: priorLastGoodMs,
            error: 'Missing credential auth_index; cannot query provider quota',
          };
          continue;
        }

        try {
          const observedAtMs = nowFn();
          const retryOpts = { timeoutMs, maxRetries, baseBackoffMs, sleep: sleepFn };
          const meta: BaseSnapshotMeta = {
            proxyInstanceId: identity.proxyInstanceId,
            upstreamAccountId: resolvedUpstreamId,
            subscriptionId: identity.subscriptionId,
            providerId,
            accountLabel: identity.accountLabel,
            authId: identity.authId,
            authIndex,
            accountId: identity.accountId,
            observedAtMs,
          };

          let rawParsed: QuotaSnapshotDTO[] = [];
          let planType: string | null = cached?.planType ?? null;

          if (providerId === 'codex') {
            const headers: Record<string, string> = { ...CODEX_HEADERS };
            const codexAcct = resolveCodexAccountId(file);
            if (codexAcct) headers['Chatgpt-Account-Id'] = codexAcct;
            const res = await callWithTimeoutAndRetry(
              caller,
              {
                authIndex,
                method: 'GET',
                url: FIXED_PROVIDER_QUOTA_URLS.codexUsage,
                header: headers,
              },
              retryOpts,
              options.signal
            );
            if (res.statusCode < 200 || res.statusCode >= 300) {
              const err = new Error(getApiCallError(res)) as Error & { status?: number };
              err.status = res.statusCode;
              throw err;
            }
            const parsed = parseCodexQuotaSnapshots(res.body, meta);
            rawParsed = parsed.snapshots;
            planType = parsed.planType ?? planType;
          } else if (providerId === 'claude') {
            const [usageRes, profileSettled] = await Promise.all([
              callWithTimeoutAndRetry(
                caller,
                {
                  authIndex,
                  method: 'GET',
                  url: FIXED_PROVIDER_QUOTA_URLS.claudeUsage,
                  header: CLAUDE_HEADERS,
                },
                retryOpts,
                options.signal
              ),
              callWithTimeoutAndRetry(
                caller,
                {
                  authIndex,
                  method: 'GET',
                  url: FIXED_PROVIDER_QUOTA_URLS.claudeProfile,
                  header: CLAUDE_HEADERS,
                },
                { ...retryOpts, maxRetries: 0 },
                options.signal
              ).catch(() => null),
            ]);
            if (usageRes.statusCode < 200 || usageRes.statusCode >= 300) {
              const err = new Error(getApiCallError(usageRes)) as Error & { status?: number };
              err.status = usageRes.statusCode;
              throw err;
            }
            if (
              profileSettled &&
              profileSettled.statusCode >= 200 &&
              profileSettled.statusCode < 300
            ) {
              planType = resolveClaudePlanFromProfile(profileSettled.body) ?? planType;
            }
            rawParsed = parseClaudeQuotaSnapshots(usageRes.body, { ...meta, planType });
          } else {
            const projectId = await resolveAntigravityProjectId(file, caller, {
              allowRawCredentialFallback: options.allowRawCredentialFallback === true,
              projectIdOverrides: options.projectIdOverrides,
              signal: options.signal,
            });
            if (!projectId) {
              results[idx] = {
                credentialKey: identity.credentialKey,
                credentialName: file.name,
                providerId,
                proxyInstanceId: identity.proxyInstanceId,
                identityStatus: identity.identityStatus,
                upstreamAccountId: resolvedUpstreamId,
                subscriptionId: identity.subscriptionId,
                accountLabel: identity.accountLabel,
                status: 'error',
                outcome: 'missing_project_id',
                planType: cached?.planType ?? null,
                snapshots: priorWindows,
                freshSnapshots: [],
                observedAtMs: priorLastGoodMs,
                lastGoodObservedAtMs: priorLastGoodMs,
                error:
                  'Missing Antigravity project_id metadata on credential. Set project_id on the credential or supply it manually (raw credential file download is disabled by default).',
              };
              continue;
            }
            const payloads: unknown[] = [];
            let lastErrText = '';
            let lastStatus: number | undefined;
            let hadHttpSuccess = false;
            for (const url of FIXED_PROVIDER_QUOTA_URLS.antigravityQuotaUrls) {
              const res = await callWithTimeoutAndRetry(
                caller,
                {
                  authIndex,
                  method: 'POST',
                  url,
                  header: ANTIGRAVITY_HEADERS,
                  data: JSON.stringify({ project: projectId }),
                },
                retryOpts,
                options.signal
              );
              if (res.statusCode < 200 || res.statusCode >= 300) {
                lastErrText = getApiCallError(res);
                lastStatus = res.statusCode;
                if (res.statusCode === 401 || res.statusCode === 403) break;
                continue;
              }
              hadHttpSuccess = true;
              if (isRecord(res.body) && Array.isArray(res.body.groups)) {
                payloads.push(res.body);
                const hasGemini = res.body.groups.some(
                  (g) =>
                    isRecord(g) &&
                    Array.isArray(g.buckets) &&
                    g.buckets.some(
                      (b) =>
                        isRecord(b) &&
                        String(b.bucketId ?? b.bucket_id ?? '')
                          .toLowerCase()
                          .startsWith('gemini-')
                    )
                );
                if (hasGemini) break;
              }
            }
            if (!hadHttpSuccess) {
              const err = new Error(lastErrText || 'No Antigravity quota summary returned') as Error & {
                status?: number;
              };
              err.status = lastStatus;
              throw err;
            }
            rawParsed = parseAntigravityQuotaSnapshots(payloads, meta);
          }

          // P1.4: Distinguish complete vs partial vs empty_response and NEVER erase
          // previously known valid windows when a response is empty or partial!
          const validFresh = rawParsed.filter(isSnapshotValidReading);
          const unknownFresh = rawParsed.filter((s) => !isSnapshotValidReading(s));

          if (validFresh.length === 0) {
            // HTTP 2xx returned zero usable quota readings -> preserve prior cache intact!
            results[idx] = {
              credentialKey: identity.credentialKey,
              credentialName: file.name,
              providerId,
              proxyInstanceId: identity.proxyInstanceId,
              identityStatus: identity.identityStatus,
              upstreamAccountId: resolvedUpstreamId,
              subscriptionId: identity.subscriptionId,
              accountLabel: identity.accountLabel,
              status: 'ok',
              outcome: 'empty_response',
              planType,
              snapshots: priorWindows.length > 0 ? priorWindows : unknownFresh,
              freshSnapshots: [],
              observedAtMs: priorLastGoodMs,
              lastGoodObservedAtMs: priorLastGoodMs,
              fromCache: false,
            };
            continue;
          }

          const entry = this.getOrCreateCache(cacheKey);
          entry.lastSuccessMs = observedAtMs;
          if (planType) entry.planType = planType;
          for (const snap of validFresh) {
            entry.windows.set(windowDedupKey(snap), snap);
          }

          // Merge: every known valid window (updated + preserved prior windows) + any unknown-only windows without prior valid data
          const mergedDisplay = Array.from(entry.windows.values());
          for (const u of unknownFresh) {
            if (!entry.windows.has(windowDedupKey(u))) {
              mergedDisplay.push(u);
            }
          }

          const outcome: QuotaRefreshOutcome =
            unknownFresh.length > 0 ? 'partial' : 'complete';

          results[idx] = {
            credentialKey: identity.credentialKey,
            credentialName: file.name,
            providerId,
            proxyInstanceId: identity.proxyInstanceId,
            identityStatus: identity.identityStatus,
            upstreamAccountId: resolvedUpstreamId,
            subscriptionId: identity.subscriptionId,
            accountLabel: identity.accountLabel,
            status: 'ok',
            outcome,
            planType,
            snapshots: mergedDisplay,
            freshSnapshots: validFresh,
            observedAtMs,
            lastGoodObservedAtMs: observedAtMs,
            fromCache: false,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = (err as { status?: number })?.status;
          // Preserve all previous good windows & exact timestamp on failure!
          results[idx] = {
            credentialKey: identity.credentialKey,
            credentialName: file.name,
            providerId,
            proxyInstanceId: identity.proxyInstanceId,
            identityStatus: identity.identityStatus,
            upstreamAccountId: identity.upstreamAccountId,
            subscriptionId: identity.subscriptionId,
            accountLabel: identity.accountLabel,
            status: 'error',
            outcome: 'error',
            planType: cached?.planType ?? null,
            snapshots: priorWindows,
            freshSnapshots: [],
            observedAtMs: priorLastGoodMs,
            lastGoodObservedAtMs: priorLastGoodMs,
            error: msg,
            errorStatus: status,
          };
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, eligible.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }
}
