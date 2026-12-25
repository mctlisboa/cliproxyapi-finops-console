import React, { useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Divider,
  Flex,
  Icon,
  Label,
  Text,
  TextInput,
} from '@gravity-ui/uikit';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  Lock,
  Moon,
  Pulse,
  ShieldCheck,
  Sparkles,
  Sun,
} from '@gravity-ui/icons';
import { AnalyticsClient, ManagementApiAdapter } from '@cliproxy-finops/api-client';
import { useConsole } from '../state/consoleStore';

export const SignInScreen: React.FC = () => {
  const {
    theme,
    setTheme,
    connection,
    signInLive,
    enterSyntheticPreview,
  } = useConsole();

  const [proxyUrl, setProxyUrl] = useState(connection.proxyBaseUrl);
  const [mgmtKey, setMgmtKey] = useState(connection.proxyMgmtKey);
  const [showMgmtKey, setShowMgmtKey] = useState(false);

  const [showAnalytics, setShowAnalytics] = useState(false);
  const [analyticsUrl, setAnalyticsUrl] = useState(connection.analyticsBaseUrl);
  const [analyticsTok, setAnalyticsTok] = useState(connection.analyticsToken);
  const [showAnalyticsTok, setShowAnalyticsTok] = useState(false);
  const [rememberUrls, setRememberUrls] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    setInfoMsg(null);

    const cleanProxy = proxyUrl.trim().replace(/\/+$/, '');
    const cleanAnalytics = analyticsUrl.trim().replace(/\/+$/, '');
    let proxyOk = false;
    let analyticsOk = false;
    const issues: string[] = [];

    if (cleanProxy && mgmtKey.trim()) {
      try {
        const adapter = new ManagementApiAdapter({
          baseUrl: cleanProxy,
          managementKey: mgmtKey.trim(),
        });
        const caps = await adapter.detectCapabilities();
        if (caps.homeModeDetected) {
          setInfoMsg('CLIProxyAPI Home Mode detected: local management routes are disabled while FinOps telemetry runs independently.');
          proxyOk = true;
        } else if (caps.apiVersion === 'unavailable') {
          issues.push(`Could not authenticate with CLIProxyAPI at ${cleanProxy}. Verify your remote-management.secret-key and that CLIProxyAPI is reachable.`);
        } else {
          proxyOk = true;
        }
      } catch (err) {
        issues.push(`CLIProxyAPI connection failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (cleanAnalytics && (showAnalytics || !mgmtKey.trim())) {
      try {
        const client = new AnalyticsClient({
          baseUrl: cleanAnalytics,
          apiToken: analyticsTok.trim(),
        });
        // Verify against authenticated /api/v1/status so invalid API tokens are rejected immediately
        const status = await client.getStatus();
        if (status.status === 'ok' || status.status === 'degraded') {
          analyticsOk = true;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('(401)')) {
          issues.push('Analytics Service rejected the API token (HTTP 401). Open "Analytics Service (Optional)" to check ANALYTICS_API_TOKEN.');
        } else {
          issues.push(`Analytics Service unreachable at ${cleanAnalytics}.`);
        }
      }
    }

    setSubmitting(false);

    if (showAnalytics && cleanAnalytics && !analyticsOk) {
      setErrorMsg(issues.join(' '));
      return;
    }

    if (!proxyOk && !analyticsOk) {
      setErrorMsg(
        issues.length > 0
          ? issues.join(' ')
          : 'Enter your CLIProxyAPI Management Secret Key, or expand Analytics Service to connect directly to an Analytics backend.'
      );
      return;
    }

    signInLive(
      {
        proxyBaseUrl: cleanProxy || connection.proxyBaseUrl,
        proxyMgmtKey: mgmtKey.trim(),
        analyticsBaseUrl: cleanAnalytics || connection.analyticsBaseUrl,
        analyticsToken: analyticsTok.trim(),
      },
      rememberUrls
    );
  };

  return (
    <div className="cpa-signin-page">
      <header className="cpa-signin-topbar">
        <Flex alignItems="center" gap="spacing-2">
          <Icon data={Pulse} size={18} />
          <Text variant="subheader-2">CLIProxyAPI Management Console</Text>
          <Label theme="info" size="xs">Operations &amp; FinOps</Label>
        </Flex>
        <Button
          view="flat"
          size="s"
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          aria-label="Toggle theme"
        >
          <Icon data={theme === 'dark' ? Sun : Moon} size={15} />
          <Text variant="caption-2">{theme === 'dark' ? 'Light' : 'Dark'}</Text>
        </Button>
      </header>

      <main className="cpa-signin-main">
        <div className="cpa-signin-card">
          <Flex direction="column" gap="spacing-1">
            <Flex alignItems="center" gap="spacing-2">
              <Icon data={Lock} size={18} />
              <Text variant="header-2">Welcome back</Text>
            </Flex>
            <Text variant="body-1" color="secondary">
              Sign in with your CLIProxyAPI Management Key to monitor live traffic, provider health, and AI subscription economics.
            </Text>
          </Flex>

          {errorMsg && <Alert theme="danger" title="Could not sign in" message={errorMsg} />}
          {infoMsg && <Alert theme="info" title="Notice" message={infoMsg} />}

          <form onSubmit={(e) => void handleSignIn(e)}>
            <Flex direction="column" gap="spacing-3">
              {/* Field 1: CLIProxyAPI Server URL with quick presets */}
              <Flex direction="column" gap="spacing-1">
                <Flex alignItems="center" justifyContent="space-between" gap="spacing-2">
                  <Text variant="body-2">CLIProxyAPI Server URL</Text>
                  <Flex gap="spacing-1">
                    <Button
                      view="flat-secondary"
                      size="xs"
                      onClick={() => setProxyUrl('http://127.0.0.1:8317')}
                    >
                      Local (:8317)
                    </Button>
                    {typeof window !== 'undefined' && (
                      <Button
                        view="flat-secondary"
                        size="xs"
                        onClick={() => setProxyUrl(window.location.origin)}
                      >
                        This Origin
                      </Button>
                    )}
                  </Flex>
                </Flex>
                <TextInput
                  size="l"
                  placeholder="http://127.0.0.1:8317"
                  value={proxyUrl}
                  onUpdate={setProxyUrl}
                />
                <Text variant="caption-2" color="secondary">
                  Supports /v8/management (primary) with automatic /v0 fallback.
                </Text>
              </Flex>

              {/* Field 2: Management Key with show/hide toggle */}
              <Flex direction="column" gap="spacing-1">
                <Text variant="body-2">Management Secret Key</Text>
                <TextInput
                  size="l"
                  type={showMgmtKey ? 'text' : 'password'}
                  placeholder="Enter remote-management.secret-key"
                  value={mgmtKey}
                  onUpdate={setMgmtKey}
                  autoComplete="current-password"
                  endContent={
                    <Button
                      view="flat-secondary"
                      size="s"
                      onClick={() => setShowMgmtKey((v) => !v)}
                      aria-label={showMgmtKey ? 'Hide key' : 'Show key'}
                    >
                      <Icon data={Eye} size={14} />
                    </Button>
                  }
                />
                <Text variant="caption-2" color="secondary">
                  Found under <span className="cpa-mono">remote-management.secret-key</span> in your <span className="cpa-mono">config.yaml</span>.
                </Text>
              </Flex>

              {/* Collapsible Optional Analytics Service Section */}
              <div className="cpa-signin-disclosure">
                <button
                  type="button"
                  className="cpa-disclosure-trigger"
                  onClick={() => setShowAnalytics((v) => !v)}
                  aria-expanded={showAnalytics}
                >
                  <Flex alignItems="center" gap="spacing-1">
                    <Icon data={showAnalytics ? ChevronDown : ChevronRight} size={14} />
                    <Text variant="body-1">Analytics Service (Optional)</Text>
                  </Flex>
                  <Text variant="caption-2" color="secondary" className="cpa-mono">
                    {analyticsUrl || 'Not set'}
                  </Text>
                </button>

                {showAnalytics && (
                  <Flex direction="column" gap="spacing-2" style={{ paddingTop: 'var(--g-spacing-2)' }}>
                    <Flex direction="column" gap="spacing-1">
                      <Text variant="caption-2" color="secondary">Analytics Service URL</Text>
                      <TextInput
                        size="m"
                        placeholder="http://127.0.0.1:8319"
                        value={analyticsUrl}
                        onUpdate={setAnalyticsUrl}
                      />
                    </Flex>
                    <Flex direction="column" gap="spacing-1">
                      <Text variant="caption-2" color="secondary">Analytics API Token (if enabled)</Text>
                      <TextInput
                        size="m"
                        type={showAnalyticsTok ? 'text' : 'password'}
                        placeholder="ANALYTICS_API_TOKEN"
                        value={analyticsTok}
                        onUpdate={setAnalyticsTok}
                        autoComplete="off"
                        endContent={
                          <Button
                            view="flat-secondary"
                            size="xs"
                            onClick={() => setShowAnalyticsTok((v) => !v)}
                            aria-label={showAnalyticsTok ? 'Hide token' : 'Show token'}
                          >
                            <Icon data={Eye} size={14} />
                          </Button>
                        }
                      />
                    </Flex>
                  </Flex>
                )}
              </div>

              <Checkbox checked={rememberUrls} onUpdate={setRememberUrls}>
                Remember server URLs on this device (keys are never saved to disk)
              </Checkbox>

              <Button
                type="submit"
                view="action"
                size="l"
                width="max"
                loading={submitting}
              >
                Sign In to Console
              </Button>
            </Flex>
          </form>

          <Divider />

          {/* Inviting Zero-Setup Demo Entry */}
          <div className="cpa-signin-demo-box">
            <Flex direction="column" gap="spacing-2">
              <Flex alignItems="center" gap="spacing-1">
                <Icon data={Sparkles} size={15} />
                <Text variant="subheader-1">Just exploring?</Text>
              </Flex>
              <Text variant="caption-2" color="secondary">
                Try the full interactive console immediately with our reconciled 92-day synthetic dataset — no proxy or API keys required.
              </Text>
              <Button
                view="outlined"
                size="m"
                width="max"
                onClick={enterSyntheticPreview}
              >
                Launch Interactive Demo
              </Button>
            </Flex>
          </div>

          <Flex alignItems="center" gap="spacing-1">
            <Icon data={ShieldCheck} size={14} />
            <Text variant="caption-2" color="secondary">
              Session-only credentials: keys live in browser sessionStorage and clear automatically on Sign Out.
            </Text>
          </Flex>
        </div>
      </main>
    </div>
  );
};
