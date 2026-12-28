import React from 'react';
import { resolveProviderBrand, type ProviderBrandKey } from '../utils/providerBrand';

export interface ProviderLogoProps {
  provider: string | null | undefined;
  size?: 16 | 18 | 20 | 24;
  showTitle?: boolean;
}

function renderBrandSvg(key: ProviderBrandKey, monogram: string): React.ReactNode {
  switch (key) {
    case 'claude':
      // Anthropic Claude sunburst mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'codex':
      // OpenAI / Codex hexagonal knot mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M8 1.8 13.2 4.8v6.4L8 14.2 2.8 11.2V4.8L8 1.8Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case 'gemini':
      // Google Gemini 4-point sparkle mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
          <path d="M8 1.2C8.6 5.1 10.9 7.4 14.8 8c-3.9.6-6.2 2.9-6.8 6.8-.6-3.9-2.9-6.2-6.8-6.8 3.9-.6 6.2-2.9 6.8-6.8Z" />
        </svg>
      );
    case 'antigravity':
      // Antigravity orbital delta mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M8 2.2 13 13H3L8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M2.2 10.2c2.8 1.6 8.8 1.6 11.6 0"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'vertex':
      // Vertex AI prism mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M3 3.2 8 13 13 3.2M5.6 3.2 8 8.2l2.4-5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'openrouter':
      // OpenRouter branching arrows mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M2.5 8h4.2l3.8-4h3M10.5 4l3 0v3M6.7 8l3.8 4h3M10.5 12h3V9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'kimi':
      // Moonshot Kimi crescent
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M11.8 10.6A5 5 0 1 1 6.4 2.8a4.2 4.2 0 1 0 5.4 7.8Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'deepseek':
      // DeepSeek wave mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M2.2 9.2c1.6-3.2 4.3-4.6 7.4-4.2 2 .2 3.3 1.4 4.2 3-1.4 2.4-3.8 3.6-6.9 3.6-2 0-3.5-.8-4.7-2.4Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="10.2" cy="7.6" r="0.9" fill="currentColor" />
        </svg>
      );
    case 'xai':
      // xAI diagonal slash mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M3 3l10 10M13 3 3 13"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'mistral':
      // Mistral stepped M mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="3" width="2.5" height="10" rx="0.5" />
          <rect x="11.5" y="3" width="2.5" height="10" rx="0.5" />
          <rect x="5" y="5.5" width="2.5" height="4.5" rx="0.5" />
          <rect x="8.5" y="5.5" width="2.5" height="4.5" rx="0.5" />
        </svg>
      );
    case 'qwen':
      // Qwen diamond ring mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <path
            d="M8 2.2 13.5 8 8 13.8 2.5 8 8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M9.5 9.5 13 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case 'copilot':
      // Copilot visor mark
      return (
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <rect x="2.2" y="4.5" width="11.6" height="7" rx="3" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="6.2" cy="8" r="1.1" fill="currentColor" />
          <circle cx="9.8" cy="8" r="1.1" fill="currentColor" />
        </svg>
      );
    default:
      return <span className="cpa-provider-logo-mono">{monogram}</span>;
  }
}

export const ProviderLogo: React.FC<ProviderLogoProps> = ({
  provider,
  size = 18,
  showTitle = true,
}) => {
  const brand = resolveProviderBrand(provider);
  return (
    <span
      className={`cpa-provider-logo ${brand.toneClass}`}
      style={{ width: size, height: size }}
      title={showTitle ? brand.label : undefined}
      aria-label={brand.label}
      data-provider-brand={brand.key}
    >
      {renderBrandSvg(brand.key, brand.monogram)}
    </span>
  );
};
