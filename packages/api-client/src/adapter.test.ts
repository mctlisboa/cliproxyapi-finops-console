import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementApiAdapter, ManagementApiError } from './managementAdapter.ts';
import { QuotaRefreshCoordinator, classifyQuotaCredentials } from './quotaRefresh.ts';

test('01.1: ManagementApiAdapter prefers /v8/management when valid JSON object returned', async () => {
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ 'config-version': 8 }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-cpa-version': 'v8.1.38',
          'x-cpa-commit': '41c5a7007',
          'x-cpa-support-plugin': '1',
        },
      });
    }
    if (url.endsWith('/v8/management/credentials')) {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'secret-test',
    fetchImpl: mockFetch,
  });

  const caps = await adapter.detectCapabilities();
  assert.equal(caps.apiVersion, 'v8');
  assert.equal(caps.serverVersion, 'v8.1.38');
  assert.equal(caps.serverCommit, '41c5a7007');
  assert.equal(caps.supportsPlugin, true);
  assert.equal(caps.v0DeprecationWarning, false);

  await adapter.listCredentials();
  assert.ok(calls.some((c) => c.endsWith('/v8/management/credentials')));
});

test('01.1: HTML 200 interstitial is NEVER accepted as a valid v8 config', async () => {
  const mockFetch: typeof fetch = async () =>
    new Response('<!DOCTYPE html><html><body>Login required</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

  const adapter = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'secret-test',
    fetchImpl: mockFetch,
  });

  await assert.rejects(
    () => adapter.detectCapabilities(),
    (err: unknown) =>
      err instanceof ManagementApiError && err.code === 'invalid_response'
  );
  assert.equal(adapter.getCapabilities(), null);
});

test('01.1: v8 404 followed by v0 401 surfaces auth_failed instead of unavailable, and v8 500 stays outage', async () => {
  const v0AuthFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/v8/management/config')) return new Response('not found', { status: 404 });
    if (url.includes('/v0/management/config')) return new Response('unauthorized', { status: 401 });
    return new Response('not found', { status: 404 });
  };
  const a1 = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'bad-key',
    fetchImpl: v0AuthFetch,
  });
  await assert.rejects(
    () => a1.detectCapabilities(),
    (err: unknown) => err instanceof ManagementApiError && err.status === 401 && err.code === 'auth_failed'
  );

  let v0Called = false;
  const v8ErrFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/v0/')) v0Called = true;
    return new Response('internal error', { status: 503 });
  };
  const a2 = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'k',
    fetchImpl: v8ErrFetch,
  });
  await assert.rejects(
    () => a2.detectCapabilities(),
    (err: unknown) => err instanceof ManagementApiError && err.status === 503 && err.code === 'server_error'
  );
  assert.equal(v0Called, false, '5xx must NOT fall back to /v0/management');
});

test('01.3: legacy /v0/management uses /auth-files/models, rejects verifyCredential without refreshing, and rejects unsupported v0 OAuth', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ method: init?.method ?? 'GET', url });
    if (url.includes('/v8/management/')) return new Response('not found', { status: 404 });
    if (url.endsWith('/v0/management/config')) {
      return new Response(JSON.stringify({ port: 8317 }), { status: 200 });
    }
    if (url.includes('/v0/management/auth-files/models?name=seat.json')) {
      return new Response(JSON.stringify({ models: [{ id: 'claude-sonnet-4-6' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'secret-test',
    fetchImpl: mockFetch,
  });

  const caps = await adapter.detectCapabilities();
  assert.equal(caps.apiVersion, 'v0');
  assert.equal(caps.v0DeprecationWarning, true);
  assert.equal(adapter.isOperationSupported('credentials.verify'), false);

  const models = await adapter.getCredentialModels('seat.json');
  assert.equal(models.models?.[0]?.id, 'claude-sonnet-4-6');
  assert.ok(calls.some((c) => c.url.includes('/v0/management/auth-files/models?name=seat.json')));

  await assert.rejects(
    () => adapter.verifyCredential('seat.json'),
    (err: unknown) => err instanceof ManagementApiError && err.code === 'unsupported_operation'
  );
  assert.equal(calls.some((c) => c.url.includes('/refresh')), false, 'verifyCredential must NEVER start a refresh');

  await assert.rejects(
    () => adapter.startOAuth('copilot'),
    (err: unknown) => err instanceof ManagementApiError && err.code === 'unsupported_operation'
  );
  assert.equal(calls.some((c) => c.url.includes('anthropic-auth-url')), false, 'unsupported v0 provider must NOT silently route to Anthropic');
});

test('12.1, 09.2, 16.1: parses X-CPA-SUPPORT-PLUGIN=0, kebab-case server-id & latest-version, and v8 scoped plugin health', async () => {
  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ 'config-version': 8 }), {
        status: 200,
        headers: {
          'x-cpa-version': 'v8.1.38',
          'x-cpa-support-plugin': '0',
        },
      });
    }
    if (url.endsWith('/v8/management/server/server-id')) {
      return new Response(JSON.stringify({ 'server-id': 's1' }), { status: 200 });
    }
    if (url.endsWith('/v8/management/server/latest-version')) {
      return new Response(JSON.stringify({ 'latest-version': 'v8.1.38' }), { status: 200 });
    }
    if (url.endsWith('/v8/management/plugins/finops-usage-observer/health')) {
      return new Response('forbidden', { status: 403 });
    }
    return new Response('not found', { status: 404 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'secret-test',
    fetchImpl: mockFetch,
  });

  const caps = await adapter.detectCapabilities();
  assert.equal(caps.supportsPlugin, false, 'X-CPA-SUPPORT-PLUGIN=0 must set supportsPlugin=false');

  const sid = await adapter.getServerId();
  assert.equal(sid.server_id, 's1');
  assert.equal(sid['server-id'], 's1');

  const latest = await adapter.getLatestVersion();
  assert.equal(latest.latest_version, 'v8.1.38');
  assert.equal(latest['latest-version'], 'v8.1.38');

  // 12.1: 403 on v8 scoped plugin health must NOT fall back to v0!
  await assert.rejects(
    () => adapter.getPluginHealth('finops-usage-observer'),
    (err: unknown) => err instanceof ManagementApiError && err.status === 403
  );
  assert.equal(seenUrls.some((u) => u.includes('/v0/management/finops-usage-observer/health')), false);
});

test('05.3 & 08.1 & 14.1: refresh requires explicit target, OAuth sends is_webui=true, YAML PUT sends observed If-Match ETag', async () => {
  let capturedRefreshBody: unknown = null;
  let capturedOAuthUrl = '';
  let capturedIfMatch: string | null = null;
  let capturedInferenceAuth: string | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ 'config-version': 8 }), { status: 200 });
    }
    if (url.endsWith('/v8/management/credentials/refresh')) {
      capturedRefreshBody = init?.body ? JSON.parse(String(init.body)) : null;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes('/v8/management/oauth/auth-url')) {
      capturedOAuthUrl = url;
      return new Response(JSON.stringify({ url: 'https://auth.example/codex', state: 'st-1' }), { status: 200 });
    }
    if (url.endsWith('/v8/management/config.yaml') && (init?.method ?? 'GET') === 'GET') {
      return new Response('port: 8317\n', { status: 200, headers: { etag: '"v1"' } });
    }
    if (url.endsWith('/v8/management/config.yaml') && init?.method === 'PUT') {
      capturedIfMatch = headers.get('if-match');
      return new Response('', { status: 200, headers: { etag: '"v2"' } });
    }
    if (url.endsWith('/v1/models')) {
      capturedInferenceAuth = headers.get('authorization');
      return new Response(JSON.stringify({ data: [{ id: 'unused-model-1', owned_by: 'anthropic' }] }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'http://127.0.0.1:8317',
    managementKey: 'mgmt-secret-key',
    fetchImpl: mockFetch,
  });

  // 05.3: Empty refresh rejected before sending request
  await assert.rejects(
    () => adapter.refreshCredentials(),
    (err: unknown) => err instanceof ManagementApiError && err.status === 400
  );
  await adapter.refreshCredentials({ name: 'seat.json', authIndex: 'idx-1' });
  assert.deepEqual(capturedRefreshBody, { name: 'seat.json', auth_index: 'idx-1' });
  await adapter.refreshCredentials({ all: true });
  assert.deepEqual(capturedRefreshBody, { all: true });

  // 08.1: Codex browser login sends is_webui=true
  await adapter.startOAuth('codex');
  const oauthParsed = new URL(capturedOAuthUrl);
  assert.equal(oauthParsed.searchParams.get('is_webui'), 'true');
  assert.equal(oauthParsed.searchParams.get('provider'), 'codex');

  // 14.1: YAML save sends observed ETag validator via If-Match
  await adapter.getConfigYaml();
  await adapter.putConfigYaml('port: 8318\n');
  assert.equal(capturedIfMatch, '"v1"');

  // 16.2: Inference /v1/models NEVER sends management key
  await adapter.listInferenceModels('https://inference.example', undefined);
  assert.equal(capturedInferenceAuth, null, 'Management key must NEVER be sent to /v1/models');
});

test('09.3 & 09.4: Antigravity refresh never implicitly downloads raw credential files and unsupported families are skipped separately', async () => {
  let downloadCalled = false;
  const coord = new QuotaRefreshCoordinator();
  const caller = {
    proxyApiCall: async () => ({ status_code: 200, body: '{}' }),
    downloadCredentialText: async () => {
      downloadCalled = true;
      return JSON.stringify({ project_id: 'secret-proj' });
    },
  };

  const creds = [
    { name: 'ag-missing-proj.json', type: 'antigravity', auth_index: 'ag-1' },
    { name: 'copilot-seat.json', type: 'copilot', auth_index: 'cop-1' },
  ];

  const classified = classifyQuotaCredentials(creds);
  assert.equal(classified.eligible.length, 1);
  assert.equal(classified.skipped.length, 1);
  assert.equal(classified.skipped[0].providerId, 'copilot');
  assert.equal(classified.skipped[0].reason, 'unsupported_provider');

  const res = await coord.refreshCredentials(caller, creds, [], { proxyInstanceId: 'p1', force: true });
  assert.equal(downloadCalled, false, '09.3: Refresh All must NEVER silently download credential file');
  assert.equal(res.length, 1);
  assert.equal(res[0].outcome, 'missing_project_id');
  assert.equal(res[0].status, 'error');
});

test('plugin routes: listPluginsNormalized extracts runtime_generation and getPluginRoute sends X-CPA-Plugin-Generation', async () => {
  let capturedGeneration: string | null = null;
  let capturedPath = '';

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ port: 8317 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-CPA-VERSION': '8.1.38', 'X-CPA-SUPPORT-PLUGIN': '1' },
      });
    }
    if (url.endsWith('/v8/management/plugins')) {
      return new Response(
        JSON.stringify({
          plugins_enabled: true,
          plugins_dir: 'plugins',
          plugins: [
            {
              id: 'quota-aware',
              registered: true,
              enabled: true,
              effective_enabled: true,
              runtime_generation: 77,
              runtime_priority: 5,
              management_routes: [
                { method: 'get', path: '/subscription-routing' },
                'POST /reset',
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v8/management/plugin-routes/quota-aware/subscription-routing')) {
      capturedPath = url;
      capturedGeneration = headers.get('x-cpa-plugin-generation');
      return new Response(JSON.stringify({ accounts: [{ account: 'c1', weight: 4.73 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'https://proxy.example',
    managementKey: 'secret-key',
    fetchImpl: fakeFetch,
  });

  const list = await adapter.listPluginsNormalized();
  assert.equal(list.plugins[0].runtimeGeneration, '77');
  assert.equal(list.plugins[0].runtimePriority, 5);
  assert.deepEqual(list.plugins[0].managementRoutes, [
    { method: 'GET', path: '/subscription-routing' },
    { method: 'POST', path: '/reset' },
  ]);

  const routing = await adapter.getPluginRoute<{ accounts: Array<{ account: string; weight: number }> }>(
    'quota-aware',
    'subscription-routing',
    { generation: list.plugins[0].runtimeGeneration }
  );
  assert.equal(capturedGeneration, '77');
  assert.ok(capturedPath.endsWith('/v8/management/plugin-routes/quota-aware/subscription-routing'));
  assert.equal(routing.accounts[0].weight, 4.73);
});

test('v8 OAuth normalizes anthropic -> claude for auth-url & callback and passes provider=vertex on import', async () => {
  const requests: Array<{ method: string; url: string; body?: string }> = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ method, url, body });

    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ port: 8317 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-CPA-VERSION': '8.1.38', 'X-CPA-SUPPORT-PLUGIN': '1' },
      });
    }
    if (url.includes('/v8/management/oauth/auth-url')) {
      const parsed = new URL(url);
      if (parsed.searchParams.get('provider') !== 'claude') {
        return new Response(JSON.stringify({ error: 'provider_not_found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ url: 'https://claude.ai/oauth/authorize', state: 'st-claude' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/v8/management/oauth/callback')) {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/v8/management/oauth/import')) {
      const parsed = new URL(url);
      if (parsed.searchParams.get('provider') !== 'vertex') {
        return new Response(JSON.stringify({ error: 'provider is required' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, project_id: 'gcp-proj' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };

  const adapter = new ManagementApiAdapter({
    baseUrl: 'https://proxy.example',
    managementKey: 'secret-key',
    fetchImpl: fakeFetch,
  });

  // Both 'anthropic' alias and canonical 'claude' must hit provider=claude with is_webui=true
  const res1 = await adapter.startOAuth('anthropic');
  assert.equal(res1.state, 'st-claude');
  const res2 = await adapter.startOAuth('claude');
  assert.equal(res2.state, 'st-claude');

  const authCalls = requests.filter((r) => r.url.includes('/v8/management/oauth/auth-url'));
  assert.equal(authCalls.length, 2);
  for (const c of authCalls) {
    const u = new URL(c.url);
    assert.equal(u.searchParams.get('provider'), 'claude');
    assert.equal(u.searchParams.get('is_webui'), 'true');
  }

  // Manual callback normalizes provider='anthropic' -> 'claude'
  await adapter.submitOAuthCallback({ provider: 'anthropic', redirect_url: 'http://localhost/cb?code=123' });
  const cbCall = requests.find((r) => r.url.endsWith('/v8/management/oauth/callback'));
  assert.ok(cbCall?.body);
  assert.equal(JSON.parse(cbCall.body).provider, 'claude');

  // Vertex import includes ?provider=vertex
  const impRes = await adapter.importVertexCredential(new Blob(['{}']), 'sa.json', 'us-central1');
  assert.equal(impRes.project_id, 'gcp-proj');
  const impCall = requests.find((r) => r.url.includes('/v8/management/oauth/import'));
  assert.ok(impCall);
  assert.equal(new URL(impCall.url).searchParams.get('provider'), 'vertex');
});
