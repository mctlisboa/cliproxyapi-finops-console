import type { PluginMenu } from '@cliproxy-finops/analytics-contracts';
import type { StartOAuthResponse } from '@cliproxy-finops/api-client';

/**
 * 13.1: Resolves an advertised plugin menu path strictly to the CLIProxyAPI plugin
 * resource endpoint (`/v0/resource/plugins/<id>/<path>`), accepting canonical core
 * paths unchanged without prepending `/v0/resource/plugins/<id>/` a second time,
 * and rejecting unsafe schemes, external hosts, mismatched plugin IDs, or `..`.
 */
export function resolveSafePluginPageUrl(
  baseUrl: string,
  pluginId: string,
  menu: PluginMenu
): string | null {
  const rawPath = (menu.path || '').trim();
  if (!rawPath) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawPath) || rawPath.startsWith('//') || rawPath.includes('..')) {
    return null;
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const encodedId = encodeURIComponent(pluginId);
  const canonicalPrefixRaw = `/v0/resource/plugins/${pluginId}/`;
  const canonicalPrefixEnc = `/v0/resource/plugins/${encodedId}/`;

  if (rawPath.startsWith(canonicalPrefixRaw) || rawPath.startsWith(canonicalPrefixEnc)) {
    const rest = rawPath.startsWith(canonicalPrefixRaw)
      ? rawPath.slice(canonicalPrefixRaw.length)
      : rawPath.slice(canonicalPrefixEnc.length);
    const cleanRest = rest.replace(/^\/+/, '');
    if (!cleanRest) return null;
    return `${cleanBase}/v0/resource/plugins/${encodedId}/${cleanRest}`;
  }

  if (rawPath.startsWith('/v0/resource/plugins/') || rawPath.startsWith('v0/resource/plugins/')) {
    const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    if (normalized.startsWith(canonicalPrefixRaw) || normalized.startsWith(canonicalPrefixEnc)) {
      const rest = normalized.startsWith(canonicalPrefixRaw)
        ? normalized.slice(canonicalPrefixRaw.length)
        : normalized.slice(canonicalPrefixEnc.length);
      const cleanRest = rest.replace(/^\/+/, '');
      if (!cleanRest) return null;
      return `${cleanBase}/v0/resource/plugins/${encodedId}/${cleanRest}`;
    }
    return null;
  }

  const cleanRel = rawPath.replace(/^\/+/, '');
  if (!cleanRel) return null;
  return `${cleanBase}/v0/resource/plugins/${encodedId}/${cleanRel}`;
}

export type OAuthAttemptPhase =
  | 'idle'
  | 'starting'
  | 'awaiting_auth'
  | 'polling'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'error';

export interface OAuthAttemptState {
  attemptId: number;
  connectionVersion: number;
  provider: string | null;
  phase: OAuthAttemptPhase;
  authUrl: string | null;
  stateToken: string | null;
  userCode: string | null;
  verificationUri: string | null;
  expiresAtMs: number | null;
  message: string | null;
  error: string | null;
}

export function createInitialOAuthAttemptState(connectionVersion = 0): OAuthAttemptState {
  return {
    attemptId: 0,
    connectionVersion,
    provider: null,
    phase: 'idle',
    authUrl: null,
    stateToken: null,
    userCode: null,
    verificationUri: null,
    expiresAtMs: null,
    message: null,
    error: null,
  };
}

/**
 * 08.6: Immediately clears any prior provider URL, state token, device code,
 * and error whenever a new OAuth attempt begins.
 */
export function reduceOAuthStartBegin(
  prev: OAuthAttemptState,
  provider: string,
  connectionVersion: number
): OAuthAttemptState {
  return {
    attemptId: prev.attemptId + 1,
    connectionVersion,
    provider,
    phase: 'starting',
    authUrl: null,
    stateToken: null,
    userCode: null,
    verificationUri: null,
    expiresAtMs: null,
    message: `Starting ${provider} authorization…`,
    error: null,
  };
}

/**
 * 08.6: Applies a startOAuth response ONLY if attemptId and connectionVersion
 * still match the active attempt. Never retains an older provider's URL on a
 * state-only or device-code response.
 */
export function reduceOAuthStartSuccess(
  current: OAuthAttemptState,
  attemptId: number,
  connectionVersion: number,
  res: StartOAuthResponse,
  nowMs = Date.now()
): OAuthAttemptState {
  if (current.attemptId !== attemptId || current.connectionVersion !== connectionVersion) {
    return current;
  }
  const url = typeof res.url === 'string' && /^https?:\/\//i.test(res.url.trim()) ? res.url.trim() : null;
  const verUri =
    typeof res.verification_uri_complete === 'string' && /^https?:\/\//i.test(res.verification_uri_complete.trim())
      ? res.verification_uri_complete.trim()
      : typeof res.verification_uri === 'string' && /^https?:\/\//i.test(res.verification_uri.trim())
      ? res.verification_uri.trim()
      : null;
  const stateToken = typeof res.state === 'string' && res.state.trim() ? res.state.trim() : null;
  const userCode = typeof res.user_code === 'string' && res.user_code.trim() ? res.user_code.trim() : null;
  const expiresAtMs =
    typeof res.expires_in === 'number' && Number.isFinite(res.expires_in) && res.expires_in > 0
      ? nowMs + res.expires_in * 1000
      : null;

  return {
    ...current,
    phase: 'awaiting_auth',
    authUrl: url,
    stateToken,
    userCode,
    verificationUri: verUri,
    expiresAtMs,
    message: url
      ? `Authorization URL ready for ${current.provider}. Open it below or copy the link.`
      : userCode
      ? `Device code ready for ${current.provider}. Enter the code at the verification URL.`
      : stateToken
      ? `Authorization session started for ${current.provider} (state: ${stateToken}).`
      : `Authorization response received for ${current.provider}.`,
    error: null,
  };
}

/**
 * 08.6: Applies a startOAuth failure ONLY if attemptId & connectionVersion match,
 * ensuring authUrl is null and an explicit error is set.
 */
export function reduceOAuthStartError(
  current: OAuthAttemptState,
  attemptId: number,
  connectionVersion: number,
  errMsg: string
): OAuthAttemptState {
  if (current.attemptId !== attemptId || current.connectionVersion !== connectionVersion) {
    return current;
  }
  return {
    ...current,
    phase: 'error',
    authUrl: null,
    stateToken: null,
    userCode: null,
    verificationUri: null,
    expiresAtMs: null,
    message: null,
    error: errMsg || 'OAuth authorization failed to start.',
  };
}

/**
 * 16.1: Semantic version comparison supporting prerelease suffixes (`v8.1.38` vs `8.1.35`, `v1.0.0-rc.2` vs `v1.0.0`).
 * Returns -1 if a < b, 0 if equal, 1 if a > b, null if unparseable.
 */
export function compareSemver(aRaw: string | null | undefined, bRaw: string | null | undefined): number | null {
  const parse = (s: string | null | undefined) => {
    if (!s) return null;
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(s.trim());
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ?? '',
    };
  };
  const a = parse(aRaw);
  const b = parse(bRaw);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre === b.pre ? 0 : a.pre < b.pre ? -1 : 1;
}

export interface MergeLogsOptions {
  /** Previous `after` cursor sent to the server (0 if initial fetch). */
  previousCursor?: number;
  /** `latest-timestamp` returned by the server on this poll. */
  nextCursor?: number;
  /** Maximum lines retained in the ring buffer. */
  maxLines?: number;
}

/**
 * 15.1 + P2 #8: Boundary-aware incremental log merger.
 * Never deduplicates with an orderless `Set(prev.slice(-25))`, which would
 * silently drop legitimate repeated identical log lines.
 *
 * - When `previousCursor > 0` and `nextCursor > previousCursor`, the server's
 *   `after` cursor strictly advanced, so every incoming line is appended verbatim.
 * - Otherwise (unchanged cursor or server omits timestamps), trims only the
 *   longest contiguous suffix-of-`prev` === prefix-of-`incoming` overlap so
 *   re-delivered tails are not duplicated while repeated new lines survive.
 */
export function mergeIncrementalLogLines(
  prev: readonly string[],
  incoming: readonly string[],
  options: MergeLogsOptions = {}
): string[] {
  const maxLines = options.maxLines ?? 2000;
  if (incoming.length === 0) {
    return prev.length > maxLines ? prev.slice(-maxLines) : [...prev];
  }
  if (prev.length === 0) {
    return incoming.slice(-maxLines);
  }

  const prevCursor = options.previousCursor ?? 0;
  const nextCursor = options.nextCursor;
  if (
    prevCursor > 0 &&
    typeof nextCursor === 'number' &&
    Number.isFinite(nextCursor) &&
    nextCursor > prevCursor
  ) {
    return [...prev, ...incoming].slice(-maxLines);
  }

  // Find longest contiguous suffix of `prev` matching prefix of `incoming`
  const maxOverlap = Math.min(prev.length, incoming.length);
  let overlap = 0;
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    const prevStart = prev.length - k;
    for (let i = 0; i < k; i++) {
      if (prev[prevStart + i] !== incoming[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = k;
      break;
    }
  }

  if (overlap === incoming.length) {
    return prev.length > maxLines ? prev.slice(-maxLines) : [...prev];
  }
  return [...prev, ...incoming.slice(overlap)].slice(-maxLines);
}
