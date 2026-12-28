import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Disclosure,
  Flex,
  Icon,
  Label,
  Link,
  Text,
  TextInput,
  Tooltip,
} from '@gravity-ui/uikit';
import {
  CircleCheck,
  CircleQuestion,
  CircleXmark,
  Eye,
  EyeSlash,
  Moon,
  Pulse,
  Server,
  Sun,
  TriangleExclamation,
} from '@gravity-ui/icons';
import {
  formatFriendlyHost,
  isAbortOrTimeoutError,
  probeAnalyticsService,
  probeProxyService,
  sanitizeHttpUrl,
  validateServerUrl,
  type AnalyticsProbeResult,
  type ProxyProbeResult,
  type StoredConnectionConfig,
} from '../state/connectionDiscovery';
import { useConsole } from '../state/consoleStore';

const PROGRESSIVE_MANAGEMENT_DELAY_MS = 1600;

interface PartialOffer {
  mode: 'management_only' | 'analytics_only';
  title: string;
  message: string;
  continueLabel: string;
  technicalDetail: string;
  recoverable: boolean;
  validatedConnection: StoredConnectionConfig;
  proxyResult: ProxyProbeResult | null;
  analyticsResult: AnalyticsProbeResult | null;
}

interface ProgressiveAuthState {
  host: string;
  canContinue: boolean;
  validatedConnection: StoredConnectionConfig;
  proxyResult: ProxyProbeResult;
  analyticsPromise: Promise<AnalyticsProbeResult>;
  analyticsController: AbortController;
}

function statusTheme(status: string): 'success' | 'danger' | 'warning' | 'normal' {
  if (status === 'connected') return 'success';
  if (status === 'auth_failed') return 'danger';
  if (status === 'disabled' || status === 'timeout' || status === 'unreachable' || status === 'unavailable') {
    return 'warning';
  }
  return 'normal';
}

function statusIcon(status: string) {
  if (status === 'connected') return CircleCheck;
  if (status === 'auth_failed') return CircleXmark;
  return TriangleExclamation;
}

export const SignInScreen: React.FC = () => {
  const {
    theme,
    setTheme,
    connection,
    rememberServer,
    setRememberServer,
    keepSessionCredentials,
    setKeepSessionCredentials,
    hasConfiguredServer,
    isReturningServer,
    signInLive,
    enterSyntheticPreview,
  } = useConsole();

  const [proxyUrl, setProxyUrl] = useState(connection.proxyBaseUrl);
  const [serverName, setServerName] = useState(connection.serverName ?? '');
  const [editingServer, setEditingServer] = useState(false);

  const [mgmtKey, setMgmtKey] = useState(connection.proxyMgmtKey);
  const [showMgmtKey, setShowMgmtKey] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [analyticsUrl, setAnalyticsUrl] = useState(connection.analyticsBaseUrl);
  const [analyticsTok, setAnalyticsTok] = useState(connection.analyticsToken);
  const [showAnalyticsTok, setShowAnalyticsTok] = useState(false);

  // Field-level validation errors
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null);
  const [mgmtKeyError, setMgmtKeyError] = useState<string | null>(null);
  const [analyticsUrlError, setAnalyticsUrlError] = useState<string | null>(null);

  // Request & diagnostic states
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const submittingRef = useRef(false);
  const mgmtKeyRef = useRef<HTMLInputElement>(null);
  const serverUrlInputRef = useRef<HTMLInputElement>(null);

  // Concurrency, cancellation & progressive handoff guards
  const attemptSeqRef = useRef(0);
  const continuedAttemptRef = useRef<number | null>(null);
  const proxyAbortRef = useRef<AbortController | null>(null);
  const analyticsAbortRef = useRef<AbortController | null>(null);
  const handedOffAnalyticsRef = useRef<AbortController | null>(null);
  const progressiveTimerRef = useRef<number | null>(null);

  const [proxyProbe, setProxyProbe] = useState<ProxyProbeResult | null>(null);
  const [analyticsProbe, setAnalyticsProbe] = useState<AnalyticsProbeResult | null>(null);
  const [authBanner, setAuthBanner] = useState<{
    theme: 'danger' | 'warning';
    title: string;
    message: string;
    technicalDetail?: string;
    recoverable?: boolean;
  } | null>(null);
  const [partialOffer, setPartialOffer] = useState<PartialOffer | null>(null);
  const [progressiveState, setProgressiveState] = useState<ProgressiveAuthState | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  const friendlyHost = useMemo(
    () => formatFriendlyHost(proxyUrl, serverName),
    [proxyUrl, serverName]
  );

  const clearProgressiveTimer = () => {
    if (progressiveTimerRef.current !== null) {
      window.clearTimeout(progressiveTimerRef.current);
      progressiveTimerRef.current = null;
    }
  };

  // Abort non-handed-off requests and clear timers on unmount
  useEffect(() => {
    return () => {
      clearProgressiveTimer();
      proxyAbortRef.current?.abort();
      if (analyticsAbortRef.current && analyticsAbortRef.current !== handedOffAnalyticsRef.current) {
        analyticsAbortRef.current.abort();
      }
    };
  }, []);

  // Returning / pre-configured users: focus management key input immediately
  useEffect(() => {
    if (hasConfiguredServer && !editingServer) {
      mgmtKeyRef.current?.focus();
    }
  }, [hasConfiguredServer, editingServer]);

  useEffect(() => {
    if (editingServer) {
      serverUrlInputRef.current?.focus();
    }
  }, [editingServer]);

  const clearBanners = () => {
    setAuthBanner(null);
    setPartialOffer(null);
    setProgressiveState(null);
    setShowDetails(false);
  };

  /**
   * Invalidates all cached probe badges, errors, partial-access offers,
   * and cancels any in-flight connection attempt whenever credentials or endpoints change.
   */
  const invalidateConnectionState = () => {
    attemptSeqRef.current += 1;
    continuedAttemptRef.current = null;
    clearProgressiveTimer();
    proxyAbortRef.current?.abort();
    proxyAbortRef.current = null;
    if (analyticsAbortRef.current && analyticsAbortRef.current !== handedOffAnalyticsRef.current) {
      analyticsAbortRef.current.abort();
    }
    analyticsAbortRef.current = null;
    submittingRef.current = false;
    setSubmitting(false);
    setTesting(false);
    setProxyProbe(null);
    setAnalyticsProbe(null);
    clearBanners();
  };

  const buildCleanConnection = (): StoredConnectionConfig => ({
    proxyBaseUrl: sanitizeHttpUrl(proxyUrl) ?? proxyUrl.trim(),
    proxyMgmtKey: mgmtKey.trim(),
    analyticsBaseUrl: sanitizeHttpUrl(analyticsUrl) ?? analyticsUrl.trim(),
    analyticsToken: analyticsTok.trim(),
    serverName: serverName.trim(),
  });

  const handleUseCurrentServer = () => {
    if (typeof window === 'undefined') return;
    const origin = window.location.origin;
    setProxyUrl(origin);
    setAnalyticsUrl(origin);
    setServerName('');
    setProxyUrlError(null);
    setAnalyticsUrlError(null);
    invalidateConnectionState();
  };

  const handleTestConnection = async () => {
    if (testing || submittingRef.current) return;
    const pErr = validateServerUrl(proxyUrl, false);
    const aErr = validateServerUrl(analyticsUrl, false);
    setProxyUrlError(pErr);
    setAnalyticsUrlError(aErr);
    if (pErr || aErr) return;

    const attemptId = ++attemptSeqRef.current;
    clearProgressiveTimer();
    proxyAbortRef.current?.abort();
    if (analyticsAbortRef.current && analyticsAbortRef.current !== handedOffAnalyticsRef.current) {
      analyticsAbortRef.current.abort();
    }
    const pController = new AbortController();
    const aController = new AbortController();
    proxyAbortRef.current = pController;
    analyticsAbortRef.current = aController;

    setTesting(true);
    setProxyProbe(null);
    setAnalyticsProbe(null);
    clearBanners();

    const snap = buildCleanConnection();
    try {
      const [pRes, aRes] = await Promise.all([
        snap.proxyBaseUrl
          ? probeProxyService(snap.proxyBaseUrl, snap.proxyMgmtKey, { signal: pController.signal })
          : Promise.resolve<ProxyProbeResult>({
              status: 'not_configured',
              shortLabel: 'Not set',
              userMessage: 'No proxy server address entered.',
              technicalDetail: 'Proxy server URL is empty.',
              capabilities: null,
            }),
        snap.analyticsBaseUrl
          ? probeAnalyticsService(snap.analyticsBaseUrl, snap.analyticsToken, { signal: aController.signal })
          : Promise.resolve<AnalyticsProbeResult>({
              status: 'not_configured',
              shortLabel: 'Not set',
              userMessage: 'No analytics service address entered.',
              technicalDetail: 'Analytics service URL is empty.',
              health: null,
            }),
      ]);
      if (attemptSeqRef.current !== attemptId || pController.signal.aborted || aController.signal.aborted) {
        return;
      }
      setProxyProbe(pRes);
      setAnalyticsProbe(aRes);
    } catch (err) {
      if (attemptSeqRef.current !== attemptId || isAbortOrTimeoutError(err)) {
        return;
      }
    } finally {
      if (attemptSeqRef.current === attemptId) {
        setTesting(false);
      }
    }
  };

  const executeSignIn = async () => {
    if (submittingRef.current) return;

    const cleanKey = mgmtKey.trim();
    const cleanProxy = proxyUrl.trim();
    const cleanAnalytics = analyticsUrl.trim();

    // Validate URL fields inline
    const pUrlErr = cleanKey || !cleanAnalytics ? validateServerUrl(cleanProxy, true) : validateServerUrl(cleanProxy, false);
    const aUrlErr = validateServerUrl(cleanAnalytics, false);
    setProxyUrlError(pUrlErr);
    setAnalyticsUrlError(aUrlErr);

    // Require a management key unless operator intentionally left it blank while providing analytics in Advanced
    const analyticsOnlyIntent = !cleanKey && Boolean(cleanAnalytics) && (advancedOpen || Boolean(analyticsTok.trim()));
    if (!cleanKey && !analyticsOnlyIntent) {
      setMgmtKeyError('Enter your management key to sign in.');
      mgmtKeyRef.current?.focus();
      return;
    }
    setMgmtKeyError(null);

    if (pUrlErr) {
      setEditingServer(true);
      return;
    }
    if (aUrlErr) {
      setAdvancedOpen(true);
      return;
    }

    const attemptId = ++attemptSeqRef.current;
    continuedAttemptRef.current = null;
    clearProgressiveTimer();
    proxyAbortRef.current?.abort();
    if (analyticsAbortRef.current && analyticsAbortRef.current !== handedOffAnalyticsRef.current) {
      analyticsAbortRef.current.abort();
    }

    const pController = new AbortController();
    const aController = new AbortController();
    proxyAbortRef.current = pController;
    analyticsAbortRef.current = aController;

    const validatedConn = buildCleanConnection();

    submittingRef.current = true;
    setSubmitting(true);
    setTesting(false);
    setProxyProbe(null);
    setAnalyticsProbe(null);
    clearBanners();

    try {
      const proxyPromise: Promise<ProxyProbeResult | null> =
        validatedConn.proxyMgmtKey && validatedConn.proxyBaseUrl
          ? probeProxyService(validatedConn.proxyBaseUrl, validatedConn.proxyMgmtKey, {
              signal: pController.signal,
            })
          : Promise.resolve(null);

      let analyticsSettled = false;
      const analyticsPromise: Promise<AnalyticsProbeResult | null> = validatedConn.analyticsBaseUrl
        ? probeAnalyticsService(validatedConn.analyticsBaseUrl, validatedConn.analyticsToken, {
            signal: aController.signal,
          }).then((res) => {
            analyticsSettled = true;
            return res;
          })
        : Promise.resolve(null).then(() => {
            analyticsSettled = true;
            return null;
          });

      // Case 1: Analytics-only intent (no management key entered)
      if (!validatedConn.proxyMgmtKey) {
        const aRes = await analyticsPromise;
        if (attemptSeqRef.current !== attemptId || aController.signal.aborted) return;
        setAnalyticsProbe(aRes);
        if (aRes?.status === 'connected') {
          signInLive(validatedConn, {
            rememberUrls: rememberServer,
            keepCredentialsInTab: keepSessionCredentials,
            accessMode: 'analytics_only',
            initialCaps: null,
            initialHealth: aRes.health,
          });
          return;
        }
        setAuthBanner({
          theme: aRes?.status === 'auth_failed' ? 'danger' : 'warning',
          title: aRes?.status === 'auth_failed' ? 'Analytics authentication failed' : 'Analytics service unavailable',
          message: aRes?.userMessage ?? 'Could not connect to the analytics service.',
          technicalDetail: aRes?.technicalDetail,
          recoverable: aRes?.status !== 'auth_failed',
        });
        return;
      }

      // Progressive authentication: await CLIProxyAPI first so management access is never blocked by slow analytics!
      const pRes = await proxyPromise;
      if (attemptSeqRef.current !== attemptId || pController.signal.aborted) return;
      setProxyProbe(pRes);

      const proxyConnected = pRes?.status === 'connected';

      if (proxyConnected && pRes && !analyticsSettled && validatedConn.analyticsBaseUrl) {
        // Proxy succeeded immediately while optional analytics is still pending:
        // 1. Display proxy connectivity immediately
        // 2. After ~1.6s, allow management-only continuation while analytics continues in background
        const nonNullAnalyticsPromise = analyticsPromise.then(
          (res): AnalyticsProbeResult =>
            res ?? {
              status: 'not_configured',
              shortLabel: 'Not configured',
              userMessage: 'Analytics service address is not configured.',
              technicalDetail: 'Analytics service URL is empty.',
              health: null,
            }
        );

        setProgressiveState({
          host: formatFriendlyHost(validatedConn.proxyBaseUrl, validatedConn.serverName),
          canContinue: false,
          validatedConnection: validatedConn,
          proxyResult: pRes,
          analyticsPromise: nonNullAnalyticsPromise,
          analyticsController: aController,
        });

        progressiveTimerRef.current = window.setTimeout(() => {
          progressiveTimerRef.current = null;
          if (
            attemptSeqRef.current !== attemptId ||
            analyticsSettled ||
            continuedAttemptRef.current === attemptId
          ) {
            return;
          }
          setProgressiveState((prev) => (prev ? { ...prev, canContinue: true } : null));
        }, PROGRESSIVE_MANAGEMENT_DELAY_MS);
      }

      const aRes = await analyticsPromise;
      clearProgressiveTimer();
      if (
        attemptSeqRef.current !== attemptId ||
        continuedAttemptRef.current === attemptId ||
        aController.signal.aborted
      ) {
        return;
      }
      setProgressiveState(null);
      setAnalyticsProbe(aRes);

      const analyticsConnected = aRes?.status === 'connected';

      // Case 2: Both Proxy and Analytics connected -> Full Access!
      if (proxyConnected && analyticsConnected && pRes && aRes) {
        signInLive(validatedConn, {
          rememberUrls: rememberServer,
          keepCredentialsInTab: keepSessionCredentials,
          accessMode: 'full',
          initialCaps: pRes.capabilities,
          initialHealth: aRes.health,
        });
        return;
      }

      // Case 3: Proxy connected, Analytics not configured -> Management-Only directly
      if (proxyConnected && pRes && (!aRes || aRes.status === 'not_configured')) {
        signInLive(validatedConn, {
          rememberUrls: rememberServer,
          keepCredentialsInTab: keepSessionCredentials,
          accessMode: 'management_only',
          initialCaps: pRes.capabilities,
          initialHealth: null,
        });
        return;
      }

      // Case 4: Proxy connected, Analytics unavailable / timed out / rejected token
      // Offer explicit continuation into Management-only access + Retry!
      if (proxyConnected && pRes && aRes && !analyticsConnected) {
        setPartialOffer({
          mode: 'management_only',
          title: aRes.status === 'auth_failed' ? 'Analytics token rejected' : 'Analytics service unavailable',
          message:
            aRes.status === 'auth_failed'
              ? 'Your proxy connected, but the analytics token was rejected. You can fix the token in advanced settings or continue with management only.'
              : 'Your proxy connected, but the analytics service could not be reached. Usage analytics and cost reports will be unavailable until it reconnects.',
          continueLabel: 'Continue with management only',
          technicalDetail: `${pRes.technicalDetail} ${aRes.technicalDetail}`,
          recoverable: aRes.status !== 'auth_failed',
          validatedConnection: validatedConn,
          proxyResult: pRes,
          analyticsResult: aRes,
        });
        return;
      }

      // Case 5: Proxy FAILED, but Analytics SUCCEEDED
      // NEVER silently ignore the proxy failure! Surface it clearly and offer explicit Analytics-only access.
      if (!proxyConnected && analyticsConnected && pRes && aRes) {
        if (pRes.status === 'auth_failed') {
          setMgmtKeyError('Invalid management key.');
        }
        setPartialOffer({
          mode: 'analytics_only',
          title:
            pRes.status === 'auth_failed'
              ? 'Proxy sign-in failed'
              : pRes.status === 'disabled'
              ? 'Proxy management unavailable'
              : 'Proxy unreachable',
          message: `${pRes.userMessage} Your analytics service is connected if you want to view usage and cost reports without proxy management.`,
          continueLabel: 'Continue with analytics only',
          technicalDetail: `${pRes.technicalDetail} ${aRes.technicalDetail}`,
          recoverable: pRes.status === 'unreachable' || pRes.status === 'timeout',
          validatedConnection: validatedConn,
          proxyResult: pRes,
          analyticsResult: aRes,
        });
        return;
      }

      // Case 6: Proxy failed and Analytics also failed / not available
      // Simplified non-redundant feedback for invalid management key:
      // Concise inline field error + clean alert without repeating the same sentence twice.
      if (pRes?.status === 'auth_failed') {
        setMgmtKeyError('Invalid management key.');
      }
      const details = [pRes?.technicalDetail, aRes?.technicalDetail].filter(Boolean).join(' ');
      setAuthBanner({
        theme: pRes?.status === 'auth_failed' ? 'danger' : 'warning',
        title:
          pRes?.status === 'auth_failed'
            ? 'Invalid management key'
            : pRes?.status === 'disabled'
            ? 'Management access disabled'
            : pRes?.status === 'timeout'
            ? 'Connection timed out'
            : 'Unable to connect',
        message:
          pRes?.status === 'auth_failed'
            ? 'Verify the management key configured for this server and try again.'
            : pRes?.userMessage ?? 'Could not connect to the selected server.',
        technicalDetail: details || undefined,
        recoverable: pRes?.status === 'unreachable' || pRes?.status === 'timeout',
      });
    } catch (err) {
      if (attemptSeqRef.current !== attemptId || isAbortOrTimeoutError(err)) {
        return;
      }
      setAuthBanner({
        theme: 'warning',
        title: 'Unable to connect',
        message: err instanceof Error ? err.message : 'An unexpected connection error occurred.',
        recoverable: true,
      });
    } finally {
      clearProgressiveTimer();
      if (attemptSeqRef.current === attemptId && continuedAttemptRef.current !== attemptId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void executeSignIn();
  };

  const handleContinuePartial = () => {
    if (!partialOffer) return;
    signInLive(partialOffer.validatedConnection, {
      rememberUrls: rememberServer,
      keepCredentialsInTab: keepSessionCredentials,
      accessMode: partialOffer.mode,
      initialCaps: partialOffer.proxyResult?.capabilities ?? null,
      initialHealth: partialOffer.analyticsResult?.health ?? null,
    });
  };

  const handleContinueProgressive = () => {
    if (!progressiveState) return;
    continuedAttemptRef.current = attemptSeqRef.current;
    clearProgressiveTimer();
    handedOffAnalyticsRef.current = progressiveState.analyticsController;
    submittingRef.current = false;
    setSubmitting(false);
    signInLive(progressiveState.validatedConnection, {
      rememberUrls: rememberServer,
      keepCredentialsInTab: keepSessionCredentials,
      accessMode: 'management_only',
      initialCaps: progressiveState.proxyResult.capabilities,
      initialHealth: null,
      pendingAnalytics: {
        promise: progressiveState.analyticsPromise,
        controller: progressiveState.analyticsController,
      },
    });
  };

  const toggleTheme = () => setTheme(theme === 'dark' ? 'light' : 'dark');

  return (
    <div className="cpa-auth-page">
      <div className="cpa-auth-corner">
        <Button
          view="flat-secondary"
          size="s"
          onClick={toggleTheme}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
        >
          <Icon data={theme === 'dark' ? Sun : Moon} size={15} />
          <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
        </Button>
      </div>

      <main className="cpa-auth-main">
        <div className="cpa-auth-stack">
          <div className="cpa-auth-card">
            {/* Compact identity + Heading + 1 short supporting sentence */}
            <Flex direction="column" gap="spacing-2">
              <Flex alignItems="center" gap="spacing-2">
                <span className="cpa-auth-mark" aria-hidden="true">
                  <Icon data={Pulse} size={15} />
                </span>
                <Text variant="subheader-1">CLIProxyAPI</Text>
              </Flex>
              <Flex direction="column" gap="spacing-half">
                <Text variant="header-2" as="h1" className="cpa-auth-heading">
                  Sign in to CLIProxyAPI
                </Text>
                <Text variant="body-1" color="secondary">
                  {isReturningServer
                    ? 'Enter your management key to reconnect to your server.'
                    : 'Manage your AI proxy and monitor subscription usage.'}
                </Text>
              </Flex>
            </Flex>

            {/* Status & Error Announcements (Screen Reader Live Region) */}
            <div role="status" aria-live="polite" className="cpa-auth-live-region">
              {progressiveState && (
                <Alert
                  theme="info"
                  title={`Proxy connected (${progressiveState.host})`}
                  message={
                    <Flex direction="column" gap="spacing-2">
                      <Text variant="body-1">
                        {progressiveState.canContinue
                          ? 'Analytics service is still responding. You can continue with management only — full access will activate automatically once analytics connects.'
                          : 'Checking analytics service…'}
                      </Text>
                      {progressiveState.canContinue && (
                        <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                          <Button
                            view="outlined-action"
                            size="s"
                            type="button"
                            onClick={handleContinueProgressive}
                          >
                            Continue with management only
                          </Button>
                        </Flex>
                      )}
                    </Flex>
                  }
                />
              )}

              {authBanner && (
                <Alert
                  theme={authBanner.theme}
                  title={authBanner.title}
                  message={
                    <Flex direction="column" gap="spacing-2">
                      <Text variant="body-1">{authBanner.message}</Text>
                      {authBanner.technicalDetail && showDetails && (
                        <Text variant="caption-2" color="secondary" className="cpa-mono">
                          {authBanner.technicalDetail}
                        </Text>
                      )}
                      <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                        {authBanner.recoverable && (
                          <Button
                            view="outlined"
                            size="xs"
                            type="button"
                            onClick={() => void executeSignIn()}
                            disabled={submitting}
                          >
                            Retry
                          </Button>
                        )}
                        {authBanner.technicalDetail && (
                          <Button
                            view="flat-secondary"
                            size="xs"
                            type="button"
                            onClick={() => setShowDetails((v) => !v)}
                          >
                            {showDetails ? 'Hide details' : 'Technical details'}
                          </Button>
                        )}
                      </Flex>
                    </Flex>
                  }
                />
              )}

              {partialOffer && (
                <Alert
                  theme="warning"
                  title={partialOffer.title}
                  message={
                    <Flex direction="column" gap="spacing-2">
                      <Text variant="body-1">{partialOffer.message}</Text>
                      {showDetails && (
                        <Text variant="caption-2" color="secondary" className="cpa-mono">
                          {partialOffer.technicalDetail}
                        </Text>
                      )}
                      <Flex alignItems="center" gap="spacing-2" wrap="wrap">
                        <Button
                          view="outlined-action"
                          size="s"
                          type="button"
                          onClick={handleContinuePartial}
                        >
                          {partialOffer.continueLabel}
                        </Button>
                        {partialOffer.recoverable && (
                          <Button
                            view="outlined"
                            size="s"
                            type="button"
                            onClick={() => void executeSignIn()}
                            disabled={submitting}
                          >
                            Retry
                          </Button>
                        )}
                        <Button
                          view="flat-secondary"
                          size="xs"
                          type="button"
                          onClick={() => setShowDetails((v) => !v)}
                        >
                          {showDetails ? 'Hide details' : 'Technical details'}
                        </Button>
                      </Flex>
                    </Flex>
                  }
                />
              )}
            </div>

            <form onSubmit={handleSubmit} noValidate>
              {/* Password manager username association */}
              <input
                type="text"
                name="username"
                autoComplete="username"
                value={friendlyHost}
                readOnly
                tabIndex={-1}
                aria-hidden="true"
                className="cpa-sr-only"
              />

              <Flex direction="column" gap="spacing-3">
                {/* Selected Server Row with inline Change action */}
                <Flex direction="column" gap="spacing-2">
                  <div className="cpa-server-bar">
                    <Flex alignItems="center" gap="spacing-2" className="cpa-server-meta">
                      <Icon data={Server} size={15} />
                      <Text variant="body-2" ellipsis title={proxyUrl}>
                        {friendlyHost}
                      </Text>
                      <Tooltip
                        content="Server address is detected automatically from your deployment or last saved session."
                        placement="top"
                        openDelay={150}
                      >
                        <button
                          type="button"
                          className="cpa-help-icon-btn"
                          aria-label="About selected server"
                        >
                          <Icon data={CircleQuestion} size={14} />
                        </button>
                      </Tooltip>
                    </Flex>
                    <Button
                      view="flat-action"
                      size="xs"
                      type="button"
                      onClick={() => setEditingServer((v) => !v)}
                      aria-expanded={editingServer}
                    >
                      {editingServer ? 'Done' : 'Change'}
                    </Button>
                  </div>

                  {editingServer && (
                    <Flex direction="column" gap="spacing-2" className="cpa-server-edit">
                      <Flex direction="column" gap="spacing-1">
                        <label htmlFor="cpa-proxy-url-inline" className="cpa-field-label">
                          <Text variant="caption-2" color="secondary">Server address</Text>
                        </label>
                        <TextInput
                          id="cpa-proxy-url-inline"
                          size="l"
                          type="url"
                          controlRef={serverUrlInputRef}
                          placeholder="https://proxy.example.com"
                          value={proxyUrl}
                          onUpdate={(v) => {
                            setProxyUrl(v);
                            if (proxyUrlError) setProxyUrlError(validateServerUrl(v, true));
                            invalidateConnectionState();
                          }}
                          validationState={proxyUrlError ? 'invalid' : undefined}
                          errorMessage={proxyUrlError ?? undefined}
                          errorPlacement="outside"
                        />
                      </Flex>
                      <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                        <TextInput
                          id="cpa-server-name-inline"
                          size="m"
                          placeholder="Friendly name (optional)"
                          value={serverName}
                          onUpdate={setServerName}
                        />
                        <Button
                          view="flat-secondary"
                          size="s"
                          type="button"
                          onClick={handleUseCurrentServer}
                        >
                          Use current
                        </Button>
                      </Flex>
                    </Flex>
                  )}
                </Flex>

                {/* Management Key Input */}
                <Flex direction="column" gap="spacing-1">
                  <Flex alignItems="center" gap="spacing-1">
                    <label htmlFor="cpa-mgmt-key" className="cpa-field-label">
                      <Text variant="body-2">Management key</Text>
                    </label>
                    <Tooltip
                      content="Use the management secret key configured for your CLIProxyAPI server. Keys are kept only for this browser session and never written to disk."
                      placement="top"
                      openDelay={150}
                    >
                      <button
                        type="button"
                        className="cpa-help-icon-btn"
                        aria-label="Management key help"
                      >
                        <Icon data={CircleQuestion} size={14} />
                      </button>
                    </Tooltip>
                  </Flex>

                  <TextInput
                    id="cpa-mgmt-key"
                    name="password"
                    size="xl"
                    type={showMgmtKey ? 'text' : 'password'}
                    placeholder="Enter management key"
                    value={mgmtKey}
                    controlRef={mgmtKeyRef}
                    autoComplete="current-password"
                    onUpdate={(v) => {
                      setMgmtKey(v);
                      if (mgmtKeyError) setMgmtKeyError(null);
                      invalidateConnectionState();
                    }}
                    validationState={mgmtKeyError ? 'invalid' : undefined}
                    errorMessage={mgmtKeyError ?? undefined}
                    errorPlacement="outside"
                    endContent={
                      <Button
                        view="flat-secondary"
                        size="m"
                        type="button"
                        onClick={() => setShowMgmtKey((v) => !v)}
                        aria-label={showMgmtKey ? 'Hide management key' : 'Show management key'}
                        aria-pressed={showMgmtKey}
                      >
                        <Icon data={showMgmtKey ? EyeSlash : Eye} size={16} />
                      </Button>
                    }
                  />
                </Flex>

                {/* Remember Server & Opt-in Per-Tab Credential Retention Checkboxes (01.2) */}
                <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
                  <Checkbox
                    size="m"
                    checked={rememberServer}
                    onUpdate={setRememberServer}
                    disabled={submitting}
                  >
                    Remember this server
                  </Checkbox>
                  <Checkbox
                    size="m"
                    checked={keepSessionCredentials}
                    onUpdate={setKeepSessionCredentials}
                    disabled={submitting}
                  >
                    Keep session in this tab
                  </Checkbox>
                </Flex>

                {/* Primary Sign-In Button (44px height = size="xl") */}
                <Button
                  type="submit"
                  view="action"
                  size="xl"
                  width="max"
                  loading={submitting}
                  disabled={submitting}
                >
                  {submitting ? 'Connecting…' : 'Sign in'}
                </Button>

                {/* Collapsible Advanced Connection Settings (collapsed by default) */}
                <Disclosure
                  size="m"
                  arrowPosition="end"
                  expanded={advancedOpen}
                  onUpdate={setAdvancedOpen}
                  summary={
                    <Text variant="body-1" color="secondary">
                      Advanced connection settings
                    </Text>
                  }
                  className="cpa-auth-advanced"
                >
                  <Flex direction="column" gap="spacing-3" className="cpa-auth-advanced-body">
                    <Flex direction="column" gap="spacing-1">
                      <label htmlFor="cpa-adv-proxy-url" className="cpa-field-label">
                        <Text variant="caption-2" color="secondary">CLIProxyAPI server URL</Text>
                      </label>
                      <TextInput
                        id="cpa-adv-proxy-url"
                        size="l"
                        type="url"
                        placeholder="https://proxy.example.com"
                        value={proxyUrl}
                        onUpdate={(v) => {
                          setProxyUrl(v);
                          if (proxyUrlError) setProxyUrlError(validateServerUrl(v, false));
                          invalidateConnectionState();
                        }}
                        validationState={proxyUrlError ? 'invalid' : undefined}
                        errorMessage={proxyUrlError ?? undefined}
                        errorPlacement="outside"
                      />
                    </Flex>

                    <Flex direction="column" gap="spacing-1">
                      <Flex alignItems="center" gap="spacing-1">
                        <label htmlFor="cpa-adv-analytics-url" className="cpa-field-label">
                          <Text variant="caption-2" color="secondary">Analytics service URL</Text>
                        </label>
                        <Tooltip
                          content="Optional FinOps analytics backend for usage history, subscriptions, and cost allocation."
                          placement="top"
                          openDelay={150}
                        >
                          <button
                            type="button"
                            className="cpa-help-icon-btn"
                            aria-label="Analytics service URL help"
                          >
                            <Icon data={CircleQuestion} size={13} />
                          </button>
                        </Tooltip>
                      </Flex>
                      <TextInput
                        id="cpa-adv-analytics-url"
                        size="l"
                        type="url"
                        placeholder="http://127.0.0.1:8319"
                        value={analyticsUrl}
                        onUpdate={(v) => {
                          setAnalyticsUrl(v);
                          if (analyticsUrlError) setAnalyticsUrlError(validateServerUrl(v, false));
                          invalidateConnectionState();
                        }}
                        validationState={analyticsUrlError ? 'invalid' : undefined}
                        errorMessage={analyticsUrlError ?? undefined}
                        errorPlacement="outside"
                      />
                    </Flex>

                    <Flex direction="column" gap="spacing-1">
                      <label htmlFor="cpa-adv-analytics-token" className="cpa-field-label">
                        <Text variant="caption-2" color="secondary">Analytics API token</Text>
                      </label>
                      <TextInput
                        id="cpa-adv-analytics-token"
                        size="l"
                        type={showAnalyticsTok ? 'text' : 'password'}
                        placeholder="Optional bearer token"
                        value={analyticsTok}
                        autoComplete="off"
                        onUpdate={(v) => {
                          setAnalyticsTok(v);
                          invalidateConnectionState();
                        }}
                        endContent={
                          <Button
                            view="flat-secondary"
                            size="s"
                            type="button"
                            onClick={() => setShowAnalyticsTok((v) => !v)}
                            aria-label={showAnalyticsTok ? 'Hide analytics token' : 'Show analytics token'}
                            aria-pressed={showAnalyticsTok}
                          >
                            <Icon data={showAnalyticsTok ? EyeSlash : Eye} size={15} />
                          </Button>
                        }
                      />
                    </Flex>

                    <Flex alignItems="center" justifyContent="space-between" gap="spacing-2" wrap="wrap">
                      <Button
                        view="flat-secondary"
                        size="s"
                        type="button"
                        onClick={handleUseCurrentServer}
                        disabled={submitting || testing}
                      >
                        Use current server
                      </Button>
                      <Button
                        view="outlined"
                        size="s"
                        type="button"
                        loading={testing}
                        disabled={submitting || testing}
                        onClick={() => void handleTestConnection()}
                      >
                        Test connection
                      </Button>
                    </Flex>

                    {/* Individual Service Connectivity Status */}
                    {(proxyProbe || analyticsProbe || progressiveState) && (
                      <Flex direction="column" gap="spacing-2" className="cpa-service-status-list">
                        {proxyProbe && (
                          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                            <Text variant="caption-2" color="secondary">CLIProxyAPI</Text>
                            <Label
                              size="xs"
                              theme={statusTheme(proxyProbe.status)}
                              icon={<Icon data={statusIcon(proxyProbe.status)} size={12} />}
                            >
                              {proxyProbe.shortLabel}
                            </Label>
                          </Flex>
                        )}
                        {analyticsProbe ? (
                          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                            <Text variant="caption-2" color="secondary">Analytics service</Text>
                            <Label
                              size="xs"
                              theme={statusTheme(analyticsProbe.status)}
                              icon={<Icon data={statusIcon(analyticsProbe.status)} size={12} />}
                            >
                              {analyticsProbe.shortLabel}
                            </Label>
                          </Flex>
                        ) : progressiveState ? (
                          <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                            <Text variant="caption-2" color="secondary">Analytics service</Text>
                            <Label size="xs" theme="info">
                              Connecting…
                            </Label>
                          </Flex>
                        ) : null}
                      </Flex>
                    )}
                  </Flex>
                </Disclosure>
              </Flex>
            </form>
          </div>

          {/* Discreet secondary demo link below the authentication card (no bordered box) */}
          <Flex justifyContent="center" className="cpa-auth-footer">
            <Link
              view="secondary"
              href="#demo"
              onClick={(e) => {
                e.preventDefault();
                invalidateConnectionState();
                enterSyntheticPreview();
              }}
            >
              Explore demo
            </Link>
          </Flex>
        </div>
      </main>
    </div>
  );
};
