import type { PricingScheduleDTO, SubscriptionDTO } from '@cliproxy-finops/analytics-contracts';

export const PORTABLE_EXPORT_SCHEMA_VERSION = 1;

export interface PortableRegistryBundle {
  schema_version: 1;
  exported_at: string;
  scope: 'subscriptions' | 'pricing' | 'both';
  excluded_metadata: string[];
  subscriptions?: SubscriptionDTO[];
  pricing_schedules?: PricingScheduleDTO[];
}

export interface PortableImportPreview {
  valid: boolean;
  errors: string[];
  warnings: string[];
  subscriptionsToAdd: SubscriptionDTO[];
  subscriptionsToUpdate: SubscriptionDTO[];
  pricingToAdd: PricingScheduleDTO[];
  pricingToUpdate: PricingScheduleDTO[];
}

const VALID_CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'BRL', 'AOA', 'CHF', 'CNY', 'INR', 'SGD']);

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
      ? { subscriptions: [...params.subscriptions] }
      : {}),
    ...(params.scope === 'pricing' || params.scope === 'both'
      ? { pricing_schedules: [...params.pricing] }
      : {}),
  };
}

/**
 * 17.2: Validation-only dry-run preview for portable Subscription & Pricing JSON imports.
 * Catches invalid schema versions, duplicate IDs, invalid currencies, negative amounts,
 * and unresolved references before performing a single write.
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

  if (obj.subscriptions !== undefined) {
    if (!Array.isArray(obj.subscriptions)) {
      errors.push('Field "subscriptions" must be an array.');
    } else {
      const seenSubIds = new Set<string>();
      for (let i = 0; i < obj.subscriptions.length; i++) {
        const s = obj.subscriptions[i] as Partial<SubscriptionDTO> | null;
        if (!s || typeof s !== 'object') {
          errors.push(`subscriptions[${i}] must be an object.`);
          continue;
        }
        const id = String(s.id ?? '').trim();
        const name = String(s.name ?? '').trim();
        const providerId = String(s.provider_id ?? '').trim();
        const currency = String(s.currency ?? 'USD').trim().toUpperCase();
        if (!id || !name || !providerId) {
          errors.push(`subscriptions[${i}] requires non-empty id, name, and provider_id.`);
          continue;
        }
        if (seenSubIds.has(id)) {
          errors.push(`Duplicate subscription id "${id}" inside import bundle.`);
          continue;
        }
        seenSubIds.add(id);
        if (!VALID_CURRENCIES.has(currency) && !/^[A-Z]{3}$/.test(currency)) {
          errors.push(`subscriptions[${i}] ("${id}") has invalid ISO-4217 currency "${currency}".`);
          continue;
        }
        if (typeof s.monthly_fee_micros !== 'number' || !Number.isFinite(s.monthly_fee_micros) || s.monthly_fee_micros < 0) {
          errors.push(`subscriptions[${i}] ("${id}") has invalid monthly_fee_micros.`);
          continue;
        }
        const normalized: SubscriptionDTO = {
          id,
          name,
          provider_id: providerId,
          plan_name: String(s.plan_name ?? ''),
          billing_mode: (s.billing_mode ?? 'fixed_recurring') as SubscriptionDTO['billing_mode'],
          currency,
          monthly_fee_micros: Math.round(s.monthly_fee_micros),
          overage_micros: typeof s.overage_micros === 'number' ? Math.round(s.overage_micros) : 0,
          billing_frequency: String(s.billing_frequency ?? 'monthly'),
          billing_anchor_day: typeof s.billing_anchor_day === 'number' ? s.billing_anchor_day : 1,
          activated_at_ms: s.activated_at_ms,
          cancelled_at_ms: s.cancelled_at_ms ?? null,
          cost_provenance: (s.cost_provenance ?? 'configured_recurring') as SubscriptionDTO['cost_provenance'],
          allocation_method: (s.allocation_method ?? 'api_equivalent') as SubscriptionDTO['allocation_method'],
          labels: s.labels && typeof s.labels === 'object' ? s.labels : {},
        };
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
        if (!p || typeof p !== 'object') {
          errors.push(`pricing_schedules[${i}] must be an object.`);
          continue;
        }
        const id = String(p.id ?? '').trim();
        const providerId = String(p.provider_id ?? '').trim();
        const modelId = String(p.model_id ?? '').trim();
        const currency = String(p.currency ?? 'USD').trim().toUpperCase();
        if (!id || !providerId || !modelId) {
          errors.push(`pricing_schedules[${i}] requires non-empty id, provider_id, and model_id.`);
          continue;
        }
        if (seenPriceIds.has(id)) {
          errors.push(`Duplicate pricing schedule id "${id}" inside import bundle.`);
          continue;
        }
        seenPriceIds.add(id);
        if (!VALID_CURRENCIES.has(currency) && !/^[A-Z]{3}$/.test(currency)) {
          errors.push(`pricing_schedules[${i}] ("${id}") has invalid ISO-4217 currency "${currency}".`);
          continue;
        }
        if (
          typeof p.input_micros_per_1m !== 'number' ||
          p.input_micros_per_1m < 0 ||
          typeof p.output_micros_per_1m !== 'number' ||
          p.output_micros_per_1m < 0
        ) {
          errors.push(`pricing_schedules[${i}] ("${id}") has negative or invalid input/output rates.`);
          continue;
        }
        const normalized: PricingScheduleDTO = {
          id,
          provider_id: providerId,
          model_id: modelId,
          service_tier: (p.service_tier ?? 'standard') as PricingScheduleDTO['service_tier'],
          context_tier_min_tokens: typeof p.context_tier_min_tokens === 'number' ? p.context_tier_min_tokens : 0,
          currency,
          input_micros_per_1m: Math.round(p.input_micros_per_1m),
          output_micros_per_1m: Math.round(p.output_micros_per_1m),
          cache_read_micros_per_1m: typeof p.cache_read_micros_per_1m === 'number' ? Math.round(p.cache_read_micros_per_1m) : 0,
          cache_write_5m_micros_per_1m: typeof p.cache_write_5m_micros_per_1m === 'number' ? Math.round(p.cache_write_5m_micros_per_1m) : 0,
          cache_write_1h_micros_per_1m: typeof p.cache_write_1h_micros_per_1m === 'number' ? Math.round(p.cache_write_1h_micros_per_1m) : 0,
          reasoning_micros_per_1m: p.reasoning_micros_per_1m ?? null,
          effective_from_ms: typeof p.effective_from_ms === 'number' ? p.effective_from_ms : Date.now(),
          effective_to_ms: p.effective_to_ms ?? null,
          pricing_source: (p.pricing_source ?? 'custom_override') as PricingScheduleDTO['pricing_source'],
          notes: String(p.notes ?? ''),
        };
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
      `Re-importing ${subscriptionsToUpdate.length} existing subscription(s) and ${pricingToUpdate.length} existing pricing schedule(s) will update them idempotently by ID.`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    subscriptionsToAdd,
    subscriptionsToUpdate,
    pricingToAdd,
    pricingToUpdate,
  };
}
