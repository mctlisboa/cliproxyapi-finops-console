import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateLargestRemainder,
  normalizeTokenBreakdown,
  priceCanonicalTokens,
  priceTokensMicros,
  usdToMicros,
} from './index.ts';

test('Anthropic Independent token accounting does not subtract cache from input', () => {
  const b = normalizeTokenBreakdown('claude', 'claude_oauth', {
    inputTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 300,
    cachedTokens: 0,
    cacheReadTokens: 8000,
    cacheCreationTokens: 2000,
    cacheCreation5mTokens: 1500,
    cacheCreation1hTokens: 500,
    totalTokens: 11800,
  });
  assert.equal(b.quality, 'complete');
  assert.equal(b.inputUncachedTokens, 1000);
  assert.equal(b.cacheReadTokens, 8000);
  assert.equal(b.cacheWrite5mTokens, 1500);
  assert.equal(b.cacheWrite1hTokens, 500);
  assert.equal(b.outputNonReasonTokens, 500);
  assert.equal(b.reasoningTokens, 300);
  assert.equal(b.totalTokens, 11800);
});

test('OpenAI/Codex Subset accounting subtracts cached from input and reasoning from output', () => {
  const b = normalizeTokenBreakdown('codex', 'codex_oauth', {
    inputTokens: 10000,
    outputTokens: 2000,
    reasoningTokens: 700,
    cachedTokens: 6000,
    cacheReadTokens: 6000,
    cacheCreationTokens: 0,
    totalTokens: 12000,
  });
  assert.equal(b.quality, 'complete');
  assert.equal(b.inputUncachedTokens, 4000);
  assert.equal(b.cacheReadTokens, 6000);
  assert.equal(b.outputNonReasonTokens, 1300);
  assert.equal(b.reasoningTokens, 700);
  assert.equal(b.totalTokens, 12000);
});

test('Gemini SeparateReasoning subtracts cache from input but keeps reasoning separate from output', () => {
  const b = normalizeTokenBreakdown('gemini', 'antigravity', {
    inputTokens: 5000,
    outputTokens: 800,
    reasoningTokens: 1200,
    cachedTokens: 3000,
    cacheReadTokens: 3000,
    cacheCreationTokens: 0,
    totalTokens: 7000,
  });
  assert.equal(b.quality, 'complete');
  assert.equal(b.inputUncachedTokens, 2000);
  assert.equal(b.outputNonReasonTokens, 800);
  assert.equal(b.reasoningTokens, 1200);
  assert.equal(b.totalTokens, 7000);
});

test('Unknown pricing schedule returns null (never coerced to zero)', () => {
  const b = normalizeTokenBreakdown('openrouter', 'openai_compat', {
    inputTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 1500,
  });
  assert.equal(priceCanonicalTokens(b, null), null);
});

test('Exact BigInt pricing and Hamilton allocation reconcile to 0 micros', () => {
  assert.equal(priceTokensMicros(1_000_000, usdToMicros(15)), 15_000_000);
  const res = allocateLargestRemainder(200_000_000, [
    { key: 'claude-code', weight: 1 },
    { key: 'codex-cli', weight: 1 },
    { key: 'cursor', weight: 1 },
  ]);
  const total = Object.values(res.allocated).reduce((a, b) => a + b, 0);
  assert.equal(total + res.unallocatedMicros, 200_000_000);
  assert.equal(res.unallocatedMicros, 0);

  // Idle subscription preserves 100% unallocated
  const idle = allocateLargestRemainder(20_000_000, []);
  assert.equal(idle.unallocatedMicros, 20_000_000);
});
