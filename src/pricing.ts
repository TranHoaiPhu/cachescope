import type { ModelPricing } from "./types.ts";

interface PricingRule {
  match: RegExp;
  pricing: ModelPricing;
}

function anthropicPricing(input: number, output: number): ModelPricing {
  return {
    input,
    output,
    cacheRead: input * 0.1,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2.0,
  };
}

function flatCachePricing(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = input,
): ModelPricing {
  return {
    input,
    output,
    cacheRead,
    cacheWrite5m: cacheWrite,
    cacheWrite1h: cacheWrite,
  };
}

const PRICING_RULES: readonly PricingRule[] = [
  // Anthropic Claude families (ordered specific -> general)
  { match: /claude-opus-4(?:[.-][01])(?:[^0-9]|$)/i, pricing: anthropicPricing(15, 75) },
  { match: /claude-opus-4(?:[.-][5-9])/i, pricing: anthropicPricing(5, 25) },
  { match: /claude-opus-5/i, pricing: anthropicPricing(5, 25) },
  { match: /claude-opus-4(?=$|-\d{8}|[^0-9.-])/i, pricing: anthropicPricing(15, 75) },
  { match: /claude-3-opus/i, pricing: anthropicPricing(15, 75) },
  { match: /claude-fable/i, pricing: anthropicPricing(8, 40) },
  { match: /claude-sonnet/i, pricing: anthropicPricing(3, 15) },
  { match: /claude-3-5-sonnet|claude-3-7-sonnet/i, pricing: anthropicPricing(3, 15) },
  { match: /claude-haiku-4|claude-haiku-5/i, pricing: anthropicPricing(1, 5) },
  { match: /claude-3-5-haiku/i, pricing: anthropicPricing(0.8, 4) },
  { match: /claude-3-haiku/i, pricing: anthropicPricing(0.25, 1.25) },

  // OpenAI families
  { match: /gpt-5(?:\.\d+)?-mini/i, pricing: flatCachePricing(0.25, 2, 0.025) },
  { match: /gpt-5(?:\.\d+)?-nano/i, pricing: flatCachePricing(0.05, 0.4, 0.005) },
  { match: /gpt-5|gpt-6/i, pricing: flatCachePricing(1.25, 10, 0.125) },
  { match: /gpt-4\.1-mini/i, pricing: flatCachePricing(0.4, 1.6, 0.1) },
  { match: /gpt-4\.1-nano/i, pricing: flatCachePricing(0.1, 0.4, 0.025) },
  { match: /gpt-4\.1/i, pricing: flatCachePricing(2, 8, 0.5) },
  { match: /gpt-4o-mini/i, pricing: flatCachePricing(0.15, 0.6, 0.075) },
  { match: /gpt-4o/i, pricing: flatCachePricing(2.5, 10, 1.25) },
  { match: /\bo3-mini|\bo4-mini/i, pricing: flatCachePricing(1.1, 4.4, 0.275) },
  { match: /\bo3\b/i, pricing: flatCachePricing(2, 8, 0.5) },

  // Google Gemini families
  { match: /gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro|gemini-4/i, pricing: flatCachePricing(1.25, 10, 0.3125) },
  { match: /gemini-2\.5-flash-lite/i, pricing: flatCachePricing(0.1, 0.4, 0.025) },
  { match: /gemini-2\.5-flash|gemini-3(?:\.\d+)?-flash/i, pricing: flatCachePricing(0.3, 2.5, 0.075) },

  // DeepSeek
  { match: /deepseek/i, pricing: flatCachePricing(0.28, 0.42, 0.028) },
];

/**
 * Strip provider/region prefixes (e.g. `anthropic/`, `us.anthropic.`, `global.anthropic.`)
 * and date suffixes before matching pricing rules.
 */
export function normalizeModelName(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:global\.|us\.|eu\.|ap\.)?(?:anthropic\.|openai\/|anthropic\/|google\/)/i, "")
    .replace(/-v\d+:\d+$/, "");
}

/** Resolve $/1M-token pricing for a model ID, or undefined when unknown. */
export function getModelPricing(modelId: string): ModelPricing | undefined {
  const normalized = normalizeModelName(modelId);
  // Check Opus 4.0/4.1 explicitly before general Opus 4.5+ match.
  if (/claude-opus-4(?:[.-][01])?(?:-\d{8})?$/i.test(normalized)) {
    return anthropicPricing(15, 75);
  }
  for (const rule of PRICING_RULES) {
    if (rule.match.test(normalized)) {
      return rule.pricing;
    }
  }
  return undefined;
}

/** Whether the model uses Anthropic-style 5m (1.25x) vs 1h (2.0x) ephemeral cache tiers. */
export function supportsAnthropicTtlTiers(modelId: string): boolean {
  return /claude/i.test(normalizeModelName(modelId));
}
