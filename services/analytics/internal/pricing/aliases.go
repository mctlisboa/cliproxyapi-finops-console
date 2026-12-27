package pricing

import "strings"

const AliasTableVersion = "2026-12-v1"

// ProviderAlias maps CLIProxyAPI provider identifiers to verified upstream catalogue provider keys.
// Preserves original IDs; never guesses from display names or strips variant/free/dated suffixes.
var providerToModelsDev = map[string]string{
	"claude":      "anthropic",
	"anthropic":   "anthropic",
	"codex":       "openai",
	"openai":      "openai",
	"gemini":      "google",
	"gemini-cli":  "google",
	"vertex":      "google",
	"aistudio":    "google",
	"antigravity": "google",
	"openrouter":  "openrouter",
	"kimi":        "moonshotai",
	"deepseek":    "deepseek",
	"xai":         "xai",
	"qwen":        "alibaba",
}

// Verified reverse fan-out: when publishing synced models.dev provider records into local
// CLIProxyAPI provider scopes, only verified provider aliases with matching billing semantics receive entries.
var modelsDevProviderTargets = map[string][]struct {
	LocalProvider string
	MatchReason   string
}{
	"anthropic": {
		{LocalProvider: "claude", MatchReason: "alias_primary"},
		{LocalProvider: "anthropic", MatchReason: "exact_primary"},
	},
	"openai": {
		{LocalProvider: "openai", MatchReason: "exact_primary"},
		{LocalProvider: "codex", MatchReason: "alias_primary"},
	},
	"google": {
		{LocalProvider: "gemini", MatchReason: "alias_primary"},
		{LocalProvider: "antigravity", MatchReason: "alias_primary"},
	},
	"moonshotai": {
		{LocalProvider: "kimi", MatchReason: "alias_primary"},
	},
	"openrouter": {
		{LocalProvider: "openrouter", MatchReason: "exact_primary"},
	},
}

// Explicit versioned model ID aliases between CLIProxyAPI/vendor hyphenated IDs and OpenRouter dotted IDs.
// Only verified 1:1 equivalents with matching billing semantics are listed.
// Dated snapshots, `:free`, `:beta`, and `:extended` variants are NEVER stripped or conflated.
var explicitOpenRouterToLocalModel = map[string]struct {
	LocalProviders []string
	LocalModelID   string
	MatchReason    string
}{
	"anthropic/claude-sonnet-4.6": {
		LocalProviders: []string{"claude", "anthropic"},
		LocalModelID:   "claude-sonnet-4-6",
		MatchReason:    "alias_fallback_estimate",
	},
	"anthropic/claude-opus-4.6": {
		LocalProviders: []string{"claude", "anthropic"},
		LocalModelID:   "claude-opus-4-6",
		MatchReason:    "alias_fallback_estimate",
	},
	"anthropic/claude-opus-4.5": {
		LocalProviders: []string{"claude", "anthropic"},
		LocalModelID:   "claude-opus-4-5",
		MatchReason:    "alias_fallback_estimate",
	},
	"anthropic/claude-haiku-4.5": {
		LocalProviders: []string{"claude", "anthropic"},
		LocalModelID:   "claude-haiku-4-5",
		MatchReason:    "alias_fallback_estimate",
	},
	"anthropic/claude-sonnet-4.5": {
		LocalProviders: []string{"claude", "anthropic"},
		LocalModelID:   "claude-sonnet-4-5",
		MatchReason:    "alias_fallback_estimate",
	},
	"openai/gpt-5.3-codex": {
		LocalProviders: []string{"codex", "openai"},
		LocalModelID:   "gpt-5.3-codex",
		MatchReason:    "exact_fallback_estimate",
	},
	"openai/gpt-5.4": {
		LocalProviders: []string{"codex", "openai"},
		LocalModelID:   "gpt-5.4",
		MatchReason:    "exact_fallback_estimate",
	},
	"openai/gpt-5.4-mini": {
		LocalProviders: []string{"codex", "openai"},
		LocalModelID:   "gpt-5.4-mini",
		MatchReason:    "exact_fallback_estimate",
	},
	"openai/gpt-4o": {
		LocalProviders: []string{"openai", "codex"},
		LocalModelID:   "gpt-4o",
		MatchReason:    "exact_fallback_estimate",
	},
	"google/gemini-2.5-pro": {
		LocalProviders: []string{"gemini", "antigravity"},
		LocalModelID:   "gemini-2.5-pro",
		MatchReason:    "exact_fallback_estimate",
	},
	"google/gemini-2.5-flash": {
		LocalProviders: []string{"gemini", "antigravity"},
		LocalModelID:   "gemini-2.5-flash",
		MatchReason:    "exact_fallback_estimate",
	},
	"deepseek/deepseek-r1": {
		LocalProviders: []string{"openrouter", "deepseek"},
		LocalModelID:   "deepseek-r1",
		MatchReason:    "exact_fallback_estimate",
	},
}

func ModelsDevProviderForLocal(localProvider string) (string, bool) {
	v, ok := providerToModelsDev[strings.ToLower(strings.TrimSpace(localProvider))]
	return v, ok
}
