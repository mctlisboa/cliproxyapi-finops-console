export type ProviderBrandKey =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'antigravity'
  | 'vertex'
  | 'openrouter'
  | 'kimi'
  | 'deepseek'
  | 'qwen'
  | 'xai'
  | 'copilot'
  | 'mistral'
  | 'unknown';

export interface ProviderBrandMeta {
  key: ProviderBrandKey;
  label: string;
  monogram: string;
  toneClass: string;
}

const BRAND_META: Record<ProviderBrandKey, ProviderBrandMeta> = {
  claude: {
    key: 'claude',
    label: 'Anthropic Claude',
    monogram: 'CL',
    toneClass: 'cpa-provider-logo-claude',
  },
  codex: {
    key: 'codex',
    label: 'OpenAI / Codex',
    monogram: 'OA',
    toneClass: 'cpa-provider-logo-codex',
  },
  gemini: {
    key: 'gemini',
    label: 'Google Gemini',
    monogram: 'GM',
    toneClass: 'cpa-provider-logo-gemini',
  },
  antigravity: {
    key: 'antigravity',
    label: 'Antigravity',
    monogram: 'AG',
    toneClass: 'cpa-provider-logo-antigravity',
  },
  vertex: {
    key: 'vertex',
    label: 'Google Vertex AI',
    monogram: 'VX',
    toneClass: 'cpa-provider-logo-vertex',
  },
  openrouter: {
    key: 'openrouter',
    label: 'OpenRouter',
    monogram: 'OR',
    toneClass: 'cpa-provider-logo-openrouter',
  },
  kimi: {
    key: 'kimi',
    label: 'Moonshot Kimi',
    monogram: 'KM',
    toneClass: 'cpa-provider-logo-generic',
  },
  deepseek: {
    key: 'deepseek',
    label: 'DeepSeek',
    monogram: 'DS',
    toneClass: 'cpa-provider-logo-gemini',
  },
  qwen: {
    key: 'qwen',
    label: 'Qwen',
    monogram: 'QW',
    toneClass: 'cpa-provider-logo-antigravity',
  },
  xai: {
    key: 'xai',
    label: 'xAI',
    monogram: 'xA',
    toneClass: 'cpa-provider-logo-generic',
  },
  copilot: {
    key: 'copilot',
    label: 'GitHub Copilot',
    monogram: 'GH',
    toneClass: 'cpa-provider-logo-generic',
  },
  mistral: {
    key: 'mistral',
    label: 'Mistral AI',
    monogram: 'MI',
    toneClass: 'cpa-provider-logo-claude',
  },
  unknown: {
    key: 'unknown',
    label: 'AI Provider',
    monogram: 'AI',
    toneClass: 'cpa-provider-logo-generic',
  },
};

export function resolveProviderBrand(providerId: string | null | undefined): ProviderBrandMeta {
  const raw = String(providerId ?? '').trim().toLowerCase();
  if (!raw) return BRAND_META.unknown;

  if (raw.includes('claude') || raw.includes('anthropic')) return BRAND_META.claude;
  if (raw.includes('antigravity') || raw.includes('agy')) return BRAND_META.antigravity;
  if (raw.includes('vertex')) return BRAND_META.vertex;
  if (raw.includes('gemini') || raw.includes('google')) return BRAND_META.gemini;
  if (raw.includes('codex') || raw.includes('openai') || raw.includes('chatgpt')) return BRAND_META.codex;
  if (raw.includes('openrouter')) return BRAND_META.openrouter;
  if (raw.includes('kimi') || raw.includes('moonshot')) return BRAND_META.kimi;
  if (raw.includes('deepseek')) return BRAND_META.deepseek;
  if (raw.includes('qwen') || raw.includes('dashscope')) return BRAND_META.qwen;
  if (raw === 'xai' || raw.includes('grok')) return BRAND_META.xai;
  if (raw.includes('copilot') || raw.includes('github')) return BRAND_META.copilot;
  if (raw.includes('mistral')) return BRAND_META.mistral;

  const letters = raw.replace(/[^a-z0-9]/g, '').slice(0, 2).toUpperCase() || 'AI';
  return {
    key: 'unknown',
    label: providerId?.trim() || 'AI Provider',
    monogram: letters,
    toneClass: 'cpa-provider-logo-generic',
  };
}
