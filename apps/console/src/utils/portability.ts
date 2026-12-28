import type {
  PortableRegistryBundleDTO,
  PricingScheduleDTO,
  SubscriptionDTO,
} from '@cliproxy-finops/analytics-contracts';

export const PORTABLE_EXPORT_SCHEMA_VERSION = 1;

export type PortableRegistryBundle = PortableRegistryBundleDTO;

export interface PortableImportPreview {
  valid: boolean;
  errors: string[];
  warnings: string[];
  bundle: PortableRegistryBundle | null;
  subscriptionsToAdd: SubscriptionDTO[];
  subscriptionsToUpdate: SubscriptionDTO[];
  pricingToAdd: PricingScheduleDTO[];
  pricingToUpdate: PricingScheduleDTO[];
}

/**
 * Supported ISO-4217 currency allowlist (mirrors backend supportedISOCurrencies, including AOA).
 * Arbitrary 3-letter codes like "ZZZ" are strictly rejected!
 */
export const SUPPORTED_CURRENCIES: ReadonlySet<string> = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'BRL', 'AOA', 'CHF', 'CNY', 'INR', 'SGD',
  'NZD', 'SEK', 'NOK', 'DKK', 'PLN', 'MXN', 'KRW', 'HKD', 'ZAR', 'AED', 'SAR', 'TRY',
  'ILS', 'CZK', 'HUF', 'RON', 'CLP', 'COP', 'PEN', 'ARS', 'TWD', 'THB', 'MYR', 'IDR',
  'PHP', 'VND', 'NGN', 'KES', 'MAD', 'EGP', 'UAH', 'BGN',
]);

const VALID_BILLING_MODES = new Set(['fixed_recurring', 'payg_metered', 'hybrid']);
const VALID_BILLING_FREQ = new Set(['monthly', 'quarterly', 'annual', 'yearly', 'custom']);
const VALID_ALLOC_METHODS = new Set(['api_equivalent', 'tokens', 'requests', 'manual']);
const VALID_COST_PROVENANCE = new Set(['confirmed_invoice', 'configured_recurring', 'metered_estimated']);
const VALID_SERVICE_TIERS = new Set(['standard', 'priority', 'flex', 'batch']);
const VALID_REASONING_MODES = new Set(['included_in_output', 'separate', 'unsupported']);
const VALID_PRICING_STATUSES = new Set(['active', 'superseded', 'retired', 'quarantined']);

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isSafeInteger(v) && v >= 0;
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isSafeInteger(v) && v > 0;
}

export function buildPortableRegistryBundle(params: {
  scope: 'subscriptions' | 'pricing' | 'both';
  subscriptions: readonly SubscriptionDTO[];
  pricing: readonly PricingScheduleDTO[];
}): PortableRegistryBundle {
  return {
    schema_version: PORTABLE_EXPORT_SCHEMA_VERSION,
    exported_at: new Date().toISOString(),
    scope: params.scope,
    excluded_metadata: [
      'raw_usage_events',
      'client_api_keys',
      'upstream_oauth_tokens',
      'confirmed_invoice_ledger_entries',
    ],
    ...(params.scope === 'subscriptions' || params.scope === 'both'
      ? { subscriptions: params.subscriptions.map((s) => ({ ...s, labels: { ...(s.labels ?? {}) } })) }
      : {}),
    ...(params.scope === 'pricing' || params.scope === 'both'
      ? {
          pricing_schedules: params.pricing.map((p) => ({
            ...p,
            ...(Array.isArray(p.unsupported_dimensions)
              ? { unsupported_dimensions: [...p.unsupported_dimensions] }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * 17.2 + PR #2 P0: Validation-only dry-run preview for portable Subscription & Pricing JSON imports.
 * - Rejects unknown currencies (e.g. "ZZZ"), negative/non-finite/unsafe monetary fields,
 *   invalid billing anchors, invalid intervals, and duplicate IDs.
 * - Preserves ALL pricing accounting semantics & provenance verbatim:
 *   cache_read_supported, cache_write_5m_supported, cache_write_1h_supported,
 *   reasoning_rate_mode, unsupported_dimensions, observed_at_ms, validated_at_ms,
 *   source_provider_id, source_model_id, match_reason, unit, is_legacy_baseline, version, status.
 */
export function previewPortableRegistryImport(
  rawJson: string,
  existingSubscriptions: readonly SubscriptionDTO[],
  existingPricing: readonly PricingScheduleDTO[]
): PortableImportPreview {
  const errors: string[] = [];
  const warnings: string[] = [];
  const subscriptionsToAdd: SubscriptionDTO[] = [];
  const subscriptionsToUpdate: SubscriptionDTO[] = [];
  const pricingToAdd: PricingScheduleDTO[] = [];
  const pricingToUpdate: PricingScheduleDTO[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      valid: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`],
      warnings,
      bundle: null,
      subscriptionsToAdd,
      subscriptionsToUpdate,
      pricingToAdd,
      pricingToUpdate,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      valid: false,
      errors: ['Bundle root must be a JSON object.'],
      warnings,
      bundle: null,
      subscriptionsToAdd,
      subscriptionsToUpdate,
      pricingToAdd,
      pricingToUpdate,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== PORTABLE_EXPORT_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schema_version "${String(obj.schema_version ?? 'missing')}" (expected ${PORTABLE_EXPORT_SCHEMA_VERSION}).`
    );
  }

  const existingSubIds = new Set(existingSubscriptions.map((s) => s.id));
  const existingPriceIds = new Set(existingPricing.map((p) => p.id));

  const normalizedSubs: SubscriptionDTO[] = [];
  const normalizedPrices: PricingScheduleDTO[] = [];

  if (obj.subscriptions !== undefined) {
    if (!Array.isArray(obj.subscriptions)) {
      errors.push('Field "subscriptions" must be an array.');
    } else {
      const seenSubIds = new Set<string>();
      for (let i = 0; i < obj.subscriptions.length; i++) {
        const s = obj.subscriptions[i] as Partial<SubscriptionDTO> | null;
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          errors.push(`subscriptions[${i}] must be an object.`);
          continue;
        }
        const id = String(s.id ?? '').trim();
        const name = String(s.name ?? '').trim();
        const providerId = String(s.provider_id ?? '').trim();
        const currency = String(s.currency ?? 'USD').trim().toUpperCase();
        let rowOk = true;
        const fail = (msg: string) => {
          rowOk = false;
          errors.push(`subscriptions[${i}] ("${id || '?'}"): ${msg}`);
        };

        if (!id || !name || !providerId) fail('requires non-empty id, name, and provider_id.');
        if (id) {
          if (seenSubIds.has(id)) fail(`duplicate subscription id "${id}" inside bundle.`);
          seenSubIds.add(id);
        }
        if (!SUPPORTED_CURRENCIES.has(currency)) {
          fail(`unsupported currency "${currency}".`);
        }
        if (!isNonNegativeSafeInt(s.monthly_fee_micros)) {
          fail('monthly_fee_micros must be a non-negative safe integer.');
        }
        const overage = s.overage_micros === undefined ? 0 : s.overage_micros;
        if (!isNonNegativeSafeInt(overage)) {
          fail('overage_micros must be a non-negative safe integer.');
        }
        const anchor = s.billing_anchor_day === undefined ? 1 : s.billing_anchor_day;
        if (typeof anchor !== 'number' || !Number.isInteger(anchor) || anchor < 1 || anchor > 31) {
          fail('billing_anchor_day must be an integer between 1 and 31.');
        }
        const billingMode = String(s.billing_mode ?? 'fixed_recurring');
        if (!VALID_BILLING_MODES.has(billingMode)) fail(`invalid billing_mode "${billingMode}".`);
        const billingFreq = String(s.billing_frequency ?? 'monthly');
        if (!VALID_BILLING_FREQ.has(billingFreq)) fail(`invalid billing_frequency "${billingFreq}".`);
        const allocMethod = String(s.allocation_method ?? 'api_equivalent');
        if (!VALID_ALLOC_METHODS.has(allocMethod)) fail(`invalid allocation_method "${allocMethod}".`);
        const costProv = String(s.cost_provenance ?? 'configured_recurring');
        if (!VALID_COST_PROVENANCE.has(costProv)) fail(`invalid cost_provenance "${costProv}".`);

        if (s.activated_at_ms !== undefined && !isNonNegativeSafeInt(s.activated_at_ms)) {
          fail('activated_at_ms must be a non-negative safe integer.');
        }
        if (s.cancelled_at_ms !== undefined && s.cancelled_at_ms !== null) {
          if (!isPositiveSafeInt(s.cancelled_at_ms)) {
            fail('cancelled_at_ms must be a positive safe integer.');
          } else if (typeof s.activated_at_ms === 'number' && s.activated_at_ms > 0 && s.cancelled_at_ms <= s.activated_at_ms) {
            fail('cancelled_at_ms must be greater than activated_at_ms.');
          }
        }

        if (!rowOk) continue;

        const normalized: SubscriptionDTO = {
          id,
          name,
          provider_id: providerId,
          plan_name: String(s.plan_name ?? ''),
          billing_mode: billingMode as SubscriptionDTO['billing_mode'],
          currency,
          monthly_fee_micros: s.monthly_fee_micros!,
          overage_micros: overage as number,
          billing_frequency: billingFreq,
          billing_anchor_day: anchor as number,
          ...(s.activated_at_ms !== undefined ? { activated_at_ms: s.activated_at_ms } : {}),
          cancelled_at_ms: s.cancelled_at_ms ?? null,
          cost_provenance: costProv as SubscriptionDTO['cost_provenance'],
          allocation_method: allocMethod as SubscriptionDTO['allocation_method'],
          labels: s.labels && typeof s.labels === 'object' && !Array.isArray(s.labels) ? { ...s.labels } : {},
        };
        normalizedSubs.push(normalized);
        if (existingSubIds.has(id)) {
          subscriptionsToUpdate.push(normalized);
        } else {
          subscriptionsToAdd.push(normalized);
        }
      }
    }
  }

  if (obj.pricing_schedules !== undefined) {
    if (!Array.isArray(obj.pricing_schedules)) {
      errors.push('Field "pricing_schedules" must be an array.');
    } else {
      const seenPriceIds = new Set<string>();
      for (let i = 0; i < obj.pricing_schedules.length; i++) {
        const p = obj.pricing_schedules[i] as Partial<PricingScheduleDTO> | null;
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          errors.push(`pricing_schedules[${i}] must be an object.`);
          continue;
        }
        const id = String(p.id ?? '').trim();
        const providerId = String(p.provider_id ?? '').trim();
        const modelId = String(p.model_id ?? '').trim();
        const currency = String(p.currency ?? 'USD').trim().toUpperCase();
        let rowOk = true;
        const fail = (msg: string) => {
          rowOk = false;
          errors.push(`pricing_schedules[${i}] ("${id || '?'}"): ${msg}`);
        };

        if (!id || !providerId || !modelId) fail('requires non-empty id, provider_id, and model_id.');
        if (id) {
          if (seenPriceIds.has(id)) fail(`duplicate pricing schedule id "${id}" inside bundle.`);
          seenPriceIds.add(id);
        }
        if (!SUPPORTED_CURRENCIES.has(currency)) {
          fail(`unsupported currency "${currency}".`);
        }

        // Validate EVERY monetary field strictly!
        if (!isNonNegativeSafeInt(p.input_micros_per_1m)) {
          fail('input_micros_per_1m must be a non-negative safe integer.');
        }
        if (!isNonNegativeSafeInt(p.output_micros_per_1m)) {
          fail('output_micros_per_1m must be a non-negative safe integer.');
        }
        const cacheRead = p.cache_read_micros_per_1m === undefined ? 0 : p.cache_read_micros_per_1m;
        if (!isNonNegativeSafeInt(cacheRead)) {
          fail('cache_read_micros_per_1m must be a non-negative safe integer.');
        }
        const cacheWrite5m = p.cache_write_5m_micros_per_1m === undefined ? 0 : p.cache_write_5m_micros_per_1m;
        if (!isNonNegativeSafeInt(cacheWrite5m)) {
          fail('cache_write_5m_micros_per_1m must be a non-negative safe integer.');
        }
        const cacheWrite1h = p.cache_write_1h_micros_per_1m === undefined ? 0 : p.cache_write_1h_micros_per_1m;
        if (!isNonNegativeSafeInt(cacheWrite1h)) {
          fail('cache_write_1h_micros_per_1m must be a non-negative safe integer.');
        }
        if (p.reasoning_micros_per_1m !== undefined && p.reasoning_micros_per_1m !== null && !isNonNegativeSafeInt(p.reasoning_micros_per_1m)) {
          fail('reasoning_micros_per_1m must be null or a non-negative safe integer.');
        }
        const ctxTier = p.context_tier_min_tokens === undefined ? 0 : p.context_tier_min_tokens;
        if (!isNonNegativeSafeInt(ctxTier)) {
          fail('context_tier_min_tokens must be a non-negative safe integer.');
        }

        // Validate effective validity interval
        if (!isPositiveSafeInt(p.effective_from_ms)) {
          fail('effective_from_ms must be a positive safe integer timestamp.');
        }
        if (p.effective_to_ms !== undefined && p.effective_to_ms !== null) {
          if (!isPositiveSafeInt(p.effective_to_ms)) {
            fail('effective_to_ms must be null or a positive safe integer timestamp.');
          } else if (typeof p.effective_from_ms === 'number' && p.effective_to_ms <= p.effective_from_ms) {
            fail('effective_to_ms must be greater than effective_from_ms.');
          }
        }

        const serviceTier = String(p.service_tier ?? 'standard');
        if (!VALID_SERVICE_TIERS.has(serviceTier)) fail(`invalid service_tier "${serviceTier}".`);
        if (p.reasoning_rate_mode !== undefined && p.reasoning_rate_mode !== '' && !VALID_REASONING_MODES.has(p.reasoning_rate_mode)) {
          fail(`invalid reasoning_rate_mode "${p.reasoning_rate_mode}".`);
        }
        const status = p.status ? String(p.status) : 'active';
        if (!VALID_PRICING_STATUSES.has(status)) fail(`invalid status "${status}".`);

        if (p.cache_read_supported !== undefined && typeof p.cache_read_supported !== 'boolean') {
          fail('cache_read_supported must be a boolean.');
        }
        if (p.cache_write_5m_supported !== undefined && typeof p.cache_write_5m_supported !== 'boolean') {
          fail('cache_write_5m_supported must be a boolean.');
        }
        if (p.cache_write_1h_supported !== undefined && typeof p.cache_write_1h_supported !== 'boolean') {
          fail('cache_write_1h_supported must be a boolean.');
        }

        if (!rowOk) continue;

        // Preserve ALL accounting semantics & provenance verbatim!
        const unsupDims = Array.isArray(p.unsupported_dimensions)
          ? Array.from(new Set(p.unsupported_dimensions.map((d) => String(d).trim()).filter(Boolean)))
          : [];
        const unsupSet = new Set(unsupDims.map((d) => d.toLowerCase()));
        const cacheReadSupported =
          typeof p.cache_read_supported === 'boolean'
            ? p.cache_read_supported
            : !unsupSet.has('cache_read');
        const cacheWrite5mSupported =
          typeof p.cache_write_5m_supported === 'boolean'
            ? p.cache_write_5m_supported
            : !unsupSet.has('cache_write_5m');
        const cacheWrite1hSupported =
          typeof p.cache_write_1h_supported === 'boolean'
            ? p.cache_write_1h_supported
            : !unsupSet.has('cache_write_1h');

        if (!cacheReadSupported) unsupSet.add('cache_read');
        if (!cacheWrite5mSupported) unsupSet.add('cache_write_5m');
        if (!cacheWrite1hSupported) unsupSet.add('cache_write_1h');
        if (p.reasoning_rate_mode === 'unsupported') unsupSet.add('reasoning');

        const normalized: PricingScheduleDTO = {
          id,
          provider_id: providerId,
          model_id: modelId,
          ...(p.source_provider_id ? { source_provider_id: String(p.source_provider_id) } : {}),
          ...(p.source_model_id ? { source_model_id: String(p.source_model_id) } : {}),
          match_reason: p.match_reason ? String(p.match_reason) : 'portable_import',
          ...(p.unit ? { unit: String(p.unit) } : {}),
          service_tier: serviceTier as PricingScheduleDTO['service_tier'],
          context_tier_min_tokens: ctxTier as number,
          currency,
          input_micros_per_1m: p.input_micros_per_1m!,
          output_micros_per_1m: p.output_micros_per_1m!,
          cache_read_micros_per_1m: cacheRead as number,
          cache_write_5m_micros_per_1m: cacheWrite5m as number,
          cache_write_1h_micros_per_1m: cacheWrite1h as number,
          reasoning_micros_per_1m: p.reasoning_micros_per_1m ?? null,
          effective_from_ms: p.effective_from_ms!,
          effective_to_ms: p.effective_to_ms ?? null,
          pricing_source: (p.pricing_source ?? 'custom_override') as PricingScheduleDTO['pricing_source'],
          ...(typeof p.version === 'number' && p.version > 0 ? { version: p.version } : {}),
          ...(p.observed_at_ms !== undefined ? { observed_at_ms: p.observed_at_ms } : {}),
          ...(p.validated_at_ms !== undefined ? { validated_at_ms: p.validated_at_ms } : {}),
          ...(typeof p.is_legacy_baseline === 'boolean' ? { is_legacy_baseline: p.is_legacy_baseline } : {}),
          cache_read_supported: cacheReadSupported,
          cache_write_5m_supported: cacheWrite5mSupported,
          cache_write_1h_supported: cacheWrite1hSupported,
          ...(p.reasoning_rate_mode ? { reasoning_rate_mode: p.reasoning_rate_mode } : {}),
          unsupported_dimensions: Array.from(unsupSet).sort(),
          status,
          notes: String(p.notes ?? ''),
        };

        normalizedPrices.push(normalized);
        if (existingPriceIds.has(id)) {
          pricingToUpdate.push(normalized);
        } else {
          pricingToAdd.push(normalized);
        }
      }
    }
  }

  if (obj.subscriptions === undefined && obj.pricing_schedules === undefined) {
    errors.push('Bundle must contain "subscriptions" and/or "pricing_schedules".');
  }

  if (subscriptionsToUpdate.length > 0 || pricingToUpdate.length > 0) {
    warnings.push(
      `Re-importing ${subscriptionsToUpdate.length} existing subscription(s) and ${pricingToUpdate.length} existing pricing schedule(s) will reconcile idempotently on the server transaction.`
    );
  }

  const bundle: PortableRegistryBundle | null =
    errors.length === 0
      ? {
          schema_version: PORTABLE_EXPORT_SCHEMA_VERSION,
          exported_at: typeof obj.exported_at === 'string' ? obj.exported_at : new Date().toISOString(),
          scope:
            normalizedSubs.length > 0 && normalizedPrices.length > 0
              ? 'both'
              : normalizedSubs.length > 0
              ? 'subscriptions'
              : 'pricing',
          ...(normalizedSubs.length > 0 ? { subscriptions: normalizedSubs } : {}),
          ...(normalizedPrices.length > 0 ? { pricing_schedules: normalizedPrices } : {}),
        }
      : null;

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    bundle,
    subscriptionsToAdd,
    subscriptionsToUpdate,
    pricingToAdd,
    pricingToUpdate,
  };
}
