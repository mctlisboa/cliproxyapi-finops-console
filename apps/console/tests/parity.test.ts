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
import { parseAllDocuments } from 'yaml';
import {
  extractConfiguredProviderGroups,
  serializeProviderGroup,
  serializeProviderGroupForV0,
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
  mergeIncrementalLogLines,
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

test('PR #2 P0.1 & P0.2: portable export/import preserves pricing semantics & unsupported cache flags and rejects invalid currencies/negative rates', () => {
  const originalSchedule = {
    id: 'price-claude-sonnet-v2',
    provider_id: 'claude',
    model_id: 'claude-sonnet-4-6',
    source_provider_id: 'anthropic',
    source_model_id: 'claude-sonnet-4-6',
    match_reason: 'exact_id',
    unit: 'usd_per_1m_tokens',
    service_tier: 'standard' as const,
    context_tier_min_tokens: 0,
    currency: 'USD',
    input_micros_per_1m: 3_000_000,
    output_micros_per_1m: 15_000_000,
    cache_read_micros_per_1m: 0,
    cache_write_5m_micros_per_1m: 3_750_000,
    cache_write_1h_micros_per_1m: 0,
    reasoning_micros_per_1m: null,
    effective_from_ms: 1_700_000_000_000,
    effective_to_ms: null,
    pricing_source: 'models_dev' as const,
    version: 2,
    observed_at_ms: 1_700_000_000_000,
    validated_at_ms: 1_700_000_100_000,
    is_legacy_baseline: false,
    cache_read_supported: false,
    cache_write_5m_supported: true,
    cache_write_1h_supported: false,
    reasoning_rate_mode: 'included_in_output' as const,
    unsupported_dimensions: ['cache_read', 'cache_write_1h'],
    status: 'active',
    notes: 'Historical negotiated rate',
  };

  // Export -> Import -> Export equivalence
  const exported1 = buildPortableRegistryBundle({
    scope: 'pricing',
    subscriptions: [],
    pricing: [originalSchedule],
  });
  const preview1 = previewPortableRegistryImport(JSON.stringify(exported1), [], []);
  assert.equal(preview1.valid, true, `Expected valid preview, got errors: ${preview1.errors.join('; ')}`);
  assert.equal(preview1.pricingToAdd.length, 1);
  const imported = preview1.pricingToAdd[0];
  assert.equal(imported.cache_read_supported, false);
  assert.equal(imported.cache_write_5m_supported, true);
  assert.equal(imported.cache_write_1h_supported, false);
  assert.equal(imported.reasoning_rate_mode, 'included_in_output');
  assert.deepEqual(imported.unsupported_dimensions, ['cache_read', 'cache_write_1h']);
  assert.equal(imported.observed_at_ms, 1_700_000_000_000);
  assert.equal(imported.validated_at_ms, 1_700_000_100_000);
  assert.equal(imported.match_reason, 'exact_id');

  const exported2 = buildPortableRegistryBundle({
    scope: 'pricing',
    subscriptions: [],
    pricing: preview1.pricingToAdd,
  });
  assert.deepEqual(exported2.pricing_schedules, exported1.pricing_schedules);

  // P0.2: Reject arbitrary 3-letter currency "ZZZ" and negative cache_read rate -500
  const invalidPricing = previewPortableRegistryImport(
    JSON.stringify({
      schema_version: 1,
      pricing_schedules: [
        {
          ...originalSchedule,
          currency: 'ZZZ',
          cache_read_micros_per_1m: -500,
        },
      ],
    }),
    [],
    []
  );
  assert.equal(invalidPricing.valid, false);
  assert.ok(invalidPricing.errors.some((e) => e.includes('ZZZ')));
  assert.ok(invalidPricing.errors.some((e) => e.includes('cache_read_micros_per_1m')));

  // Reject invalid billing anchor & reversed effective interval
  const invalidSubAndInterval = previewPortableRegistryImport(
    JSON.stringify({
      schema_version: 1,
      subscriptions: [
        {
          id: 'sub-bad',
          name: 'Bad Sub',
          provider_id: 'claude',
          plan_name: 'Pro',
          billing_mode: 'fixed_recurring',
          currency: 'AOA',
          monthly_fee_micros: -100,
          overage_micros: 0,
          billing_frequency: 'monthly',
          billing_anchor_day: 32,
          cost_provenance: 'configured_recurring',
          allocation_method: 'api_equivalent',
        },
      ],
      pricing_schedules: [
        {
          ...originalSchedule,
          effective_from_ms: 2_000_000,
          effective_to_ms: 1_000_000,
        },
      ],
    }),
    [],
    []
  );
  assert.equal(invalidSubAndInterval.valid, false);
  assert.ok(invalidSubAndInterval.errors.some((e) => e.includes('monthly_fee_micros')));
  assert.ok(invalidSubAndInterval.errors.some((e) => e.includes('billing_anchor_day')));
  assert.ok(invalidSubAndInterval.errors.some((e) => e.includes('effective_to_ms')));

  // Accept valid AOA currency
  const validAoa = previewPortableRegistryImport(
    JSON.stringify({
      schema_version: 1,
      subscriptions: [
        {
          id: 'sub-aoa',
          name: 'Angola Team Seat',
          provider_id: 'claude',
          plan_name: 'Max',
          billing_mode: 'fixed_recurring',
          currency: 'AOA',
          monthly_fee_micros: 50_000_000_000,
          overage_micros: 0,
          billing_frequency: 'monthly',
          billing_anchor_day: 15,
          cost_provenance: 'configured_recurring',
          allocation_method: 'api_equivalent',
        },
      ],
    }),
    [],
    []
  );
  assert.equal(validAoa.valid, true, `Expected AOA to be accepted, got: ${validAoa.errors.join('; ')}`);
});

test('PR #2 P1.4: legacy v0 provider serialization strips obsolete api-key, emits v0 format on v0, and preserves model metadata', () => {
  const legacyConfig = {
    'claude-api-key': [
      {
        name: 'Legacy Claude',
        'api-key': 'example-old',
        'base-url': 'https://api.anthropic.com',
        custom_group_field: 'keep-group',
        models: [
          { name: 'claude-sonnet-4-6', alias: 'sonnet', max_tokens: 8192, vendor_flag: true },
        ],
      },
    ],
    'openai-compatibility': [
      {
        name: 'or-legacy',
        'base-url': 'https://openrouter.ai/api/v1',
        'api-key-entries': [{ 'api-key': 'or-old-key', 'proxy-url': 'http://127.0.0.1:7890' }],
      },
    ],
  };

  const groups = extractConfiguredProviderGroups(legacyConfig);
  const claude = groups.find((g) => g.family === 'claude')!;
  assert.equal(claude.sourceFormat, 'v0_legacy');
  const editedClaude = {
    ...claude,
    keys: [{ ...claude.keys[0], apiKey: 'example-new' }],
  };

  // Legacy v0 wire format: top-level api-key updated, NO keys[], NO old key, model metadata preserved!
  const v0Out = serializeProviderGroup(editedClaude, 'v0');
  assert.equal(v0Out['api-key'], 'example-new');
  assert.equal('keys' in v0Out, false, 'v0 native family must not emit v8 keys[]');
  assert.equal('api-key-entries' in v0Out, false);
  assert.equal(v0Out.custom_group_field, 'keep-group');
  const v0Model = (v0Out.models as Array<Record<string, unknown>>)[0];
  assert.equal(v0Model.name, 'claude-sonnet-4-6');
  assert.equal(v0Model.max_tokens, 8192);
  assert.equal(v0Model.vendor_flag, true);

  // v8 wire format: emits keys[] with new key and REMOVES legacy top-level api-key!
  const v8Out = serializeProviderGroupForV8(editedClaude);
  assert.equal('api-key' in v8Out, false, 'v8 output must NOT retain obsolete legacy api-key');
  assert.equal('api-key-entries' in v8Out, false);
  assert.equal((v8Out.keys as Array<Record<string, unknown>>)[0]['api-key'], 'example-new');
  assert.equal((v8Out.models as Array<Record<string, unknown>>)[0].max_tokens, 8192);

  // Legacy v0 openai-compatibility emits api-key-entries[], never keys[]
  const compat = groups.find((g) => g.family === 'openai-compatibility')!;
  const compatV0 = serializeProviderGroupForV0({
    ...compat,
    keys: [{ ...compat.keys[0], apiKey: 'or-new-key' }],
  });
  assert.equal('keys' in compatV0, false);
  assert.equal('api-key' in compatV0, false);
  assert.equal((compatV0['api-key-entries'] as Array<Record<string, unknown>>)[0]['api-key'], 'or-new-key');
});

test('PR #2 P1.5: multi-document YAML patching and redaction preserve exact document count without phantom null documents', () => {
  const twoDocs = 'debug: false\napi-key: sk-secret-1\n---\nport: 8317\n';
  const patched = patchYamlDocumentPreservingComments(twoDocs, [{ path: ['debug'], value: true }]);
  const patchedDocs = parseAllDocuments(patched);
  assert.equal(patchedDocs.length, 2, `Expected exactly 2 documents after patch, got ${patchedDocs.length}:\n${patched}`);
  assert.equal(patchedDocs[0].toJS().debug, true);
  assert.deepEqual(patchedDocs[1].toJS(), { port: 8317 });
  assert.equal(patched.includes('---\n---'), false, 'Must not emit doubled --- separators');

  const redacted = redactYamlSecrets(twoDocs);
  const redactedDocs = parseAllDocuments(redacted);
  assert.equal(redactedDocs.length, 2, `Expected exactly 2 documents after redaction, got ${redactedDocs.length}:\n${redacted}`);
  assert.equal(redactedDocs[0].toJS()['api-key'], '[REDACTED]');
  assert.deepEqual(redactedDocs[1].toJS(), { port: 8317 });

  const threeDocs = 'a: 1\n---\nb: 2\n---\nc: 3\n';
  const patchedThree = patchYamlDocumentPreservingComments(threeDocs, [{ path: ['a'], value: 10 }]);
  assert.equal(parseAllDocuments(patchedThree).length, 3);
  assert.deepEqual(
    parseAllDocuments(patchedThree).map((d) => d.toJS()),
    [{ a: 10 }, { b: 2 }, { c: 3 }]
  );
});

test('PR #2 P2.8: mergeIncrementalLogLines preserves repeated identical log lines while avoiding duplicate boundary tails', () => {
  // Advancing cursor: repeated identical lines MUST all be kept!
  const afterAdvance = mergeIncrementalLogLines(
    ['POST /v1/messages 200'],
    ['POST /v1/messages 200', 'POST /v1/messages 200'],
    { previousCursor: 100, nextCursor: 101 }
  );
  assert.deepEqual(afterAdvance, [
    'POST /v1/messages 200',
    'POST /v1/messages 200',
    'POST /v1/messages 200',
  ]);

  // Unchanged cursor returning identical tail: no duplication
  const unchangedSame = mergeIncrementalLogLines(
    ['L1', 'L2'],
    ['L1', 'L2'],
    { previousCursor: 100, nextCursor: 100 }
  );
  assert.deepEqual(unchangedSame, ['L1', 'L2']);

  // No cursor (overlapping tail + new repeated lines): overlap trimmed, repeated new lines preserved!
  const overlapWithRepeats = mergeIncrementalLogLines(
    ['L1', 'L2', 'L3'],
    ['L2', 'L3', 'POST /v1/messages 200', 'POST /v1/messages 200'],
    {}
  );
  assert.deepEqual(overlapWithRepeats, [
    'L1',
    'L2',
    'L3',
    'POST /v1/messages 200',
    'POST /v1/messages 200',
  ]);
});
