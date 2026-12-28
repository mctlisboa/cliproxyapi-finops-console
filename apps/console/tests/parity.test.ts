import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHashRoute, routeToHash } from '../src/utils/hashRouting.ts';
import { normalizeQuotaWindow } from '../src/utils/quotaDisplay.ts';
import { buildRoutingBoard, previewRouteForModel } from '../src/utils/routingBoard.ts';
import {
  computeAlignedLineDiff,
  hasRedactedSecretPlaceholders,
  patchYamlDocumentPreservingComments,
  redactYamlSecrets,
  validateYamlDocumentStream,
} from '../src/utils/yamlConfig.ts';
import {
  extractConfiguredProviderGroups,
  serializeProviderGroupForV8,
  validateProviderGroup,
} from '../src/utils/providerConfig.ts';
import {
  buildPortableRegistryBundle,
  previewPortableRegistryImport,
} from '../src/utils/portability.ts';
import {
  compareSemver,
  createInitialOAuthAttemptState,
  reduceOAuthStartBegin,
  reduceOAuthStartError,
  reduceOAuthStartSuccess,
  resolveSafePluginPageUrl,
} from '../src/utils/parityHelpers.ts';

test('Routes 03/06/07/08/11/12/16: every upstream route & subview resolves with dedicated state', () => {
  assert.equal(parseHashRoute('#/routing')?.route, 'routing');
  assert.equal(parseHashRoute('#/quota')?.route, 'quota');
  assert.equal(parseHashRoute('#/quick-start')?.route, 'quick-start');
  assert.equal(parseHashRoute('#/oauth')?.route, 'oauth');
  assert.equal(parseHashRoute('#/api-keys')?.route, 'api-keys');
  assert.equal(parseHashRoute('#/auth-files/oauth-excluded')?.route, 'oauth-excluded');
  assert.equal(parseHashRoute('#/auth-files/oauth-model-alias')?.route, 'oauth-model-alias');
  assert.equal(parseHashRoute('#/system')?.route, 'system');

  const storeDirect = parseHashRoute('#/plugin-store');
  assert.equal(storeDirect?.route, 'plugins');
  assert.equal(storeDirect?.pluginView, 'store');

  const storeQuery = parseHashRoute('#/plugins?view=store');
  assert.equal(storeQuery?.route, 'plugins');
  assert.equal(storeQuery?.pluginView, 'store');

  assert.equal(routeToHash('oauth-excluded'), '#/auth-files/oauth-excluded');
  assert.equal(routeToHash('oauth-model-alias'), '#/auth-files/oauth-model-alias');
  assert.equal(routeToHash('plugins', { pluginView: 'store' }), '#/plugin-store');
  assert.equal(routeToHash('plugins', { pluginId: 'w', pluginMenuIndex: 0 }), '#/plugin-pages/w/0');
});

test('08.6: starting a new OAuth attempt clears prior provider URL on error, state-only, or out-of-order responses', () => {
  let state = createInitialOAuthAttemptState(1);
  // 1. Claude succeeds with URL
  state = reduceOAuthStartBegin(state, 'anthropic', 1);
  const claudeId = state.attemptId;
  state = reduceOAuthStartSuccess(state, claudeId, 1, { url: 'https://claude.ai/oauth/authorize?s=1', state: 's1' });
  assert.equal(state.authUrl, 'https://claude.ai/oauth/authorize?s=1');

  // 2. Codex starts -> immediately clears Claude URL, then fails -> URL stays null & error is set
  let errBranch = reduceOAuthStartBegin(state, 'codex', 1);
  assert.equal(errBranch.authUrl, null);
  errBranch = reduceOAuthStartError(errBranch, errBranch.attemptId, 1, 'Codex OAuth unavailable');
  assert.equal(errBranch.authUrl, null);
  assert.equal(errBranch.phase, 'error');
  assert.ok(errBranch.error?.includes('Codex'));

  // 3. Codex starts -> state-only response -> Claude URL MUST remain null
  let stateOnlyBranch = reduceOAuthStartBegin(state, 'codex', 1);
  stateOnlyBranch = reduceOAuthStartSuccess(stateOnlyBranch, stateOnlyBranch.attemptId, 1, { state: 'codex-state-only' });
  assert.equal(stateOnlyBranch.authUrl, null);
  assert.equal(stateOnlyBranch.stateToken, 'codex-state-only');

  // 4. Out-of-order late response from earlier attempt is ignored
  let race = reduceOAuthStartBegin(state, 'codex', 1);
  const codexAttemptId = race.attemptId;
  race = reduceOAuthStartBegin(race, 'antigravity', 1);
  const agAttemptId = race.attemptId;
  race = reduceOAuthStartSuccess(race, codexAttemptId, 1, { url: 'https://codex.stale/auth' });
  assert.equal(race.authUrl, null, 'Late response from older attempt must be ignored');
  race = reduceOAuthStartSuccess(race, agAttemptId, 1, { url: 'https://accounts.google.com/o/oauth2/auth' });
  assert.equal(race.authUrl, 'https://accounts.google.com/o/oauth2/auth');
});

test('09.1: quota window ages live on an open tab without refetching', () => {
  const t0 = Date.UTC(2026, 11, 28, 10, 0, 0);
  const snap = {
    upstream_account_id: 'acct-1',
    observed_at_ms: t0,
    age_ms: 1000,
    window_kind: 'rolling_5h',
    model_scope: '*',
    provenance: 'provider_reported' as const,
    utilization_pct: 40,
    remaining_pct: 60,
    remaining_units: null,
    limit_units: null,
    unit_label: 'percent',
    resets_at_ms: null,
    rate_limited: false,
  };

  const onArrival = normalizeQuotaWindow(snap, t0 + 1000);
  assert.equal(onArrival.isStale, false);

  const after31m = normalizeQuotaWindow(snap, t0 + 31 * 60 * 1000);
  assert.equal(after31m.isStale, true, 'Reading must become stale after 31m without refetch');
});

test('10.1 & 10.2: core cooldowns[], missing catalog unknown state, prefix enforcement, WRR zero-weight exclusion, and serving/standby tiers', () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const retryAt = new Date(now + 120_000).toISOString();

  const board = buildRoutingBoard(
    {
      routing: {
        strategy: 'weighted-round-robin',
        'force-model-prefix': true,
      },
      'api-keys': {
        claude: [
          {
            name: 'Zero-Weight Pool',
            priority: 20,
            models: [{ name: 'claude-sonnet-4-6' }],
            keys: [{ 'api-key': 'sk-zero', weight: 0 }],
          },
          {
            name: 'Standby Pool',
            priority: 5,
            models: [{ name: 'claude-sonnet-4-6' }],
            keys: [{ 'api-key': 'sk-standby', weight: 2 }],
          },
        ],
      },
    },
    [
      {
        name: 'seat-cooling.json',
        type: 'claude',
        priority: 15,
        weight: 2,
        models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
        cooldowns: [{ scope: 'model', model_key: 'claude-sonnet-4-6', retry_at: retryAt, reason: 'HTTP 429' }],
      },
      {
        name: 'seat-no-catalog.json',
        type: 'claude',
        priority: 15,
        weight: 2,
        cooldowns: [],
      },
      {
        name: 'seat-prefixed.json',
        type: 'claude',
        priority: 15,
        weight: 2,
        prefix: 'team-a',
        models: ['claude-sonnet-4-6'],
        cooldowns: [],
      },
    ],
    { nowMs: now }
  );

  // 10.1: Per-model cooldown recognized from core `cooldowns[]`
  const coolingMember = board.members.find((m) => m.location.kind === 'credential' && m.location.name === 'seat-cooling.json')!;
  assert.equal(coolingMember.cooldowns.length, 1);
  assert.equal(coolingMember.cooldowns[0].model, 'claude-sonnet-4-6');

  const sonnetPreview = previewRouteForModel(board, 'claude-sonnet-4-6', now);
  const byName = (n: string) => sonnetPreview.find((p) => p.member.name.includes(n) || p.member.key.includes(n))!;

  assert.equal(byName('seat-cooling').status, 'cooling_down');
  assert.equal(byName('seat-no-catalog').status, 'unknown', 'Missing catalog must NOT assert eligible');
  assert.equal(byName('Zero-Weight Pool').status, 'excluded', 'Zero-weight member must NOT serve under WRR');
  assert.equal(byName('seat-prefixed').status, 'excluded', 'Prefix mismatch excluded when force-model-prefix=true');
  assert.equal(byName('Standby Pool').status, 'eligible');
  assert.equal(byName('Standby Pool').tierRole, 'serving', 'Standby promotes to serving when higher tiers are ineligible');

  // Unrelated model on cooling seat stays eligible!
  const opusPreview = previewRouteForModel(board, 'claude-opus-4-6', now);
  const opusCoolingSeat = opusPreview.find((p) => p.member.key.includes('seat-cooling'))!;
  assert.equal(opusCoolingSeat.status, 'eligible');
  assert.equal(opusCoolingSeat.tierRole, 'serving');
});

test('13.1: resolveSafePluginPageUrl resolves both relative and canonical core paths exactly once and rejects traversal/other plugins', () => {
  const base = 'https://fixture.invalid';
  assert.equal(
    resolveSafePluginPageUrl(base, 'widget', { path: 'index.html', menu: 'Home', description: '' }),
    'https://fixture.invalid/v0/resource/plugins/widget/index.html'
  );
  assert.equal(
    resolveSafePluginPageUrl(base, 'widget', { path: '/v0/resource/plugins/widget/index.html', menu: 'Home', description: '' }),
    'https://fixture.invalid/v0/resource/plugins/widget/index.html'
  );
  assert.equal(
    resolveSafePluginPageUrl(base, 'widget', { path: '/v0/resource/plugins/other/index.html', menu: 'Bad', description: '' }),
    null
  );
  assert.equal(
    resolveSafePluginPageUrl(base, 'widget', { path: 'https://evil.example/x', menu: 'Bad', description: '' }),
    null
  );
});

test('14.2, 14.3, 17.1: YAML parser catches malformed flow sequences, aligned diff isolates 1-line inserts, comments/multi-doc preserved, and secrets deeply redacted', () => {
  const malformed = 'port: 8317\nrouting:\n  tags: [a, b\n';
  assert.equal(validateYamlDocumentStream(malformed).valid, false);

  const before = 'port: 8317\ndebug: false\nrouting:\n  strategy: round-robin\n';
  const after = 'port: 8317\nhost: 0.0.0.0\ndebug: false\nrouting:\n  strategy: round-robin\n';
  const diff = computeAlignedLineDiff(before, after).filter((d) => d.kind !== 'same');
  assert.equal(diff.length, 1, '1-line insertion must produce a single focused + diff line');
  assert.equal(diff[0].kind, 'add');
  assert.equal(diff[0].line, 'host: 0.0.0.0');

  const withSecrets = [
    '# Top comment preserved',
    'port: 8317',
    'proxy-url: http://alice:supersecret@proxy.internal:8080',
    'access:',
    '  api-keys:',
    '    - sk-client-live-1234',
    'api-keys:',
    '  claude:',
    '    - name: main',
    '      headers:',
    '        Authorization: Bearer tok-header-999',
    '      keys:',
    '        - api-key: sk-ant-secret-5678',
    'plugins:',
    '  configs:',
    '    finops-usage-observer:',
    '      analytics_api_token: tok-plugin-4321',
    '---',
    '# Tail document preserved',
    'extra: true',
  ].join('\n');

  assert.equal(validateYamlDocumentStream(withSecrets).documentCount, 2);

  const patched = patchYamlDocumentPreservingComments(withSecrets, [{ path: ['port'], value: 9000 }]);
  assert.ok(patched.includes('# Top comment preserved'));
  assert.ok(patched.includes('# Tail document preserved'));
  assert.ok(patched.includes('port: 9000'));

  const sanitized = redactYamlSecrets(withSecrets);
  assert.equal(sanitized.includes('supersecret'), false);
  assert.equal(sanitized.includes('sk-client-live-1234'), false);
  assert.equal(sanitized.includes('tok-header-999'), false);
  assert.equal(sanitized.includes('sk-ant-secret-5678'), false);
  assert.equal(sanitized.includes('tok-plugin-4321'), false);
  assert.equal(hasRedactedSecretPlaceholders(sanitized), true);
});

test('04.1, 04.2, 04.3: v8 nested provider groups load with zero traffic, retain unknown fields on edit, and reject duplicate aliases', () => {
  const v8Config = {
    'api-keys': {
      gemini: [{ name: 'G1', keys: [{ 'api-key': 'k1' }] }],
      interactions: [{ name: 'I1', keys: [{ 'api-key': 'k2' }] }],
      claude: [{ name: 'C1', custom_vendor_flag: 'keep-me', keys: [{ 'api-key': 'k3', custom_key_meta: 42 }] }],
      codex: [{ name: 'X1', keys: [{ 'api-key': 'k4' }] }],
      meta: [{ name: 'M1', keys: [{ 'api-key': 'k5' }] }],
      xai: [{ name: 'XA1', keys: [{ 'api-key': 'k6' }] }],
      vertex: [{ name: 'V1', keys: [{ 'api-key': 'k7' }] }],
      'openai-compatibility': [
        { name: 'or-1', 'base-url': 'https://openrouter.ai/api/v1', keys: [{ 'api-key': 'k8' }] },
        { name: 'ds-1', 'base-url': 'https://api.deepseek.com/v1', keys: [{ 'api-key': 'k9' }] },
      ],
    },
  };
  const groups = extractConfiguredProviderGroups(v8Config);
  assert.equal(groups.length, 9);

  const claudeGroup = groups.find((g) => g.family === 'claude')!;
  const serialized = serializeProviderGroupForV8({ ...claudeGroup, priority: 10 });
  assert.equal(serialized.custom_vendor_flag, 'keep-me', 'Unknown group fields must be preserved');
  assert.equal((serialized.keys as Array<Record<string, unknown>>)[0].custom_key_meta, 42, 'Unknown key fields must be preserved');

  const dupErr = validateProviderGroup({
    ...claudeGroup,
    models: [
      { name: 'm1', alias: 'fast' },
      { name: 'm2', alias: 'fast' },
    ],
  });
  assert.ok(dupErr?.includes('Duplicate model alias'));
});

test('16.1 & 17.2: semver comparison & portable registry export/import dry-run validation', () => {
  assert.equal(compareSemver('v8.1.35', 'v8.1.38'), -1);
  assert.equal(compareSemver('v8.1.38', '8.1.38'), 0);
  assert.equal(compareSemver('v1.0.0-rc.2', 'v1.0.0'), -1);

  const bundle = buildPortableRegistryBundle({
    scope: 'both',
    subscriptions: [
      {
        id: 'sub-1',
        name: 'Claude Max',
        provider_id: 'claude',
        plan_name: 'Max',
        billing_mode: 'fixed_recurring',
        currency: 'USD',
        monthly_fee_micros: 200_000_000,
        overage_micros: 0,
        billing_frequency: 'monthly',
        billing_anchor_day: 1,
        cost_provenance: 'configured_recurring',
        allocation_method: 'api_equivalent',
        labels: {},
      },
    ],
    pricing: [],
  });
  const preview = previewPortableRegistryImport(JSON.stringify(bundle), [], []);
  assert.equal(preview.valid, true);
  assert.equal(preview.subscriptionsToAdd.length, 1);

  const badCurrency = previewPortableRegistryImport(
    JSON.stringify({ ...bundle, subscriptions: [{ ...bundle.subscriptions![0], currency: 'INVALID!' }] }),
    [],
    []
  );
  assert.equal(badCurrency.valid, false);
  assert.ok(badCurrency.errors.some((e) => e.includes('currency')));
});
