import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementApiAdapter } from './managementAdapter.ts';

test('ManagementApiAdapter prefers /v8/management when available', async () => {
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/v8/management/config')) {
      return new Response(JSON.stringify({ 'config-version': 8 }), {
        status: 200,
        headers: { 'x-cpa-version': 'v8.1.38' },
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
  assert.equal(caps.v0DeprecationWarning, false);

  await adapter.listCredentials();
  assert.ok(calls.some((c) => c.endsWith('/v8/management/credentials')));
});

test('ManagementApiAdapter falls back to /v0/management with deprecation flag on pre-v8 server', async () => {
  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/v8/management/')) {
      return new Response('not found', { status: 404 });
    }
    if (url.endsWith('/v0/management/config')) {
      return new Response(JSON.stringify({ port: 8317 }), { status: 200 });
    }
    if (url.endsWith('/v0/management/auth-files')) {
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
  assert.equal(caps.apiVersion, 'v0');
  assert.equal(caps.v0DeprecationWarning, true);

  await adapter.listCredentials();
  assert.ok(calls.some((c) => c.endsWith('/v0/management/auth-files')));
});
