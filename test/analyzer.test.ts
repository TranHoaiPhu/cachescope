import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeSessions } from "../src/analyzer.ts";
import { getModelPricing } from "../src/pricing.ts";
import type { ParsedSession } from "../src/types.ts";

function makeSession(turns: ParsedSession["turns"], id = "s1"): ParsedSession {
  return {
    source: "claude-code",
    sessionId: id,
    filePath: `/tmp/${id}.jsonl`,
    project: "demo",
    turns,
  };
}

describe("analyzeSessions", () => {
  it("attributes misses to ttl_expired, prefix_mutation, and model_switch accurately", () => {
    const t0 = Date.parse("2026-11-01T10:00:00.000Z");
    const session = makeSession([
      // Turn 1: initial 100k write
      {
        kind: "assistant",
        timestampMs: t0,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 100_000, cacheWrite1h: 0 },
      },
      // Turn 2: 1m later, healthy hit
      {
        kind: "assistant",
        timestampMs: t0 + 60_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 100_000, cacheWrite: 5_000, cacheWrite1h: 0 },
      },
      // Turn 3: 10m later -> ttl_expired (105k missed)
      {
        kind: "assistant",
        timestampMs: t0 + 660_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 110_000, cacheWrite1h: 0 },
      },
      // Turn 4: 1m later, same model, only 20k read -> prefix_mutation (90k missed)
      {
        kind: "assistant",
        timestampMs: t0 + 720_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 20_000, cacheWrite: 95_000, cacheWrite1h: 0 },
      },
      // Turn 5: 30s later, switched to opus -> model_switch (115k missed)
      {
        kind: "assistant",
        timestampMs: t0 + 750_000,
        model: "claude-opus-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 120_000, cacheWrite1h: 0 },
      },
    ]);

    const report = analyzeSessions([session]);
    assert.equal(report.totalMissCount, 3);
    assert.equal(report.causes.ttl_expired.count, 1);
    assert.equal(report.causes.ttl_expired.tokens, 105_000);
    assert.equal(report.causes.prefix_mutation.count, 1);
    assert.equal(report.causes.prefix_mutation.tokens, 90_000);
    assert.equal(report.causes.model_switch.count, 1);
    assert.equal(report.causes.model_switch.tokens, 115_000);
    assert.ok(report.totalWastedCost > 1.0);
    assert.ok(report.totalSavedCost > 0.3);
  });

  it("recommends 1h TTL when frequent 10-minute pauses expire large caches", () => {
    const t0 = Date.parse("2026-11-01T10:00:00.000Z");
    const turns: ParsedSession["turns"] = [
      {
        kind: "assistant",
        timestampMs: t0,
        model: "claude-opus-4-6",
        streamKey: "main",
        usage: { input: 0, output: 100, cacheRead: 0, cacheWrite: 150_000, cacheWrite1h: 0 },
      },
    ];
    // Four turns separated by 10 minutes each on a 150k+ prompt
    for (let i = 1; i <= 4; i++) {
      turns.push({
        kind: "assistant",
        timestampMs: t0 + i * 10 * 60_000,
        model: "claude-opus-4-6",
        streamKey: "main",
        usage: { input: 0, output: 100, cacheRead: 0, cacheWrite: 150_000 + i * 2_000, cacheWrite1h: 0 },
      });
    }

    const report = analyzeSessions([makeSession(turns)]);
    assert.equal(report.ttlSimulation.avoidableMisses, 4);
    assert.equal(report.ttlSimulation.recommendedTtl, "1h");
    assert.ok(report.ttlSimulation.savings1hVs5m > 2.0);
  });

  it("recommends 5m TTL when rapid continuous turns never expire the 5m cache", () => {
    const t0 = Date.parse("2026-11-01T10:00:00.000Z");
    const turns: ParsedSession["turns"] = [];
    for (let i = 0; i < 15; i++) {
      const prevPrompt = i === 0 ? 0 : 80_000 + (i - 1) * 4_000;
      turns.push({
        kind: "assistant",
        timestampMs: t0 + i * 45_000,
        model: "claude-opus-4-6",
        streamKey: "main",
        usage: {
          input: 0,
          output: 100,
          cacheRead: prevPrompt,
          cacheWrite: i === 0 ? 80_000 : 4_000,
          cacheWrite1h: 0,
        },
      });
    }

    const report = analyzeSessions([makeSession(turns)]);
    assert.equal(report.ttlSimulation.avoidableMisses, 0);
    assert.equal(report.ttlSimulation.recommendedTtl, "5m");
    assert.ok(report.ttlSimulation.savings1hVs5m < 0);
  });

  it("does not count resets or misses below noiseFloorTokens as waste", () => {
    const t0 = Date.parse("2026-11-01T10:00:00.000Z");
    const session = makeSession([
      {
        kind: "assistant",
        timestampMs: t0,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 50_000, cacheWrite1h: 0 },
      },
      // 500 missed tokens -> below 1024 noise floor
      {
        kind: "assistant",
        timestampMs: t0 + 30_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 49_500, cacheWrite: 1_500, cacheWrite1h: 0 },
      },
      { kind: "reset", timestampMs: t0 + 60_000, model: "", streamKey: "main" },
      {
        kind: "assistant",
        timestampMs: t0 + 65_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 15_000, cacheWrite1h: 0 },
      },
    ]);

    const report = analyzeSessions([session]);
    assert.equal(report.totalMissCount, 0);
    assert.equal(report.totalWastedCost, 0);
  });

  it("distinguishes uncached_tail from prefix_mutation when explicit cache writes leave a large uncached suffix", () => {
    const t0 = Date.parse("2026-11-01T10:00:00.000Z");
    const session = makeSession([
      {
        kind: "assistant",
        timestampMs: t0,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 40_000, output: 50, cacheRead: 0, cacheWrite: 20_000, cacheWrite1h: 0 },
      },
      // Previous 20k cached prefix hit 100%, but the 40k uncached input was sent uncached again
      {
        kind: "assistant",
        timestampMs: t0 + 30_000,
        model: "claude-sonnet-4-6",
        streamKey: "main",
        usage: { input: 45_000, output: 50, cacheRead: 20_000, cacheWrite: 0, cacheWrite1h: 0 },
      },
    ]);

    const report = analyzeSessions([session]);
    assert.equal(report.causes.prefix_mutation.count, 0);
    assert.equal(report.causes.uncached_tail.count, 1);
    assert.equal(report.causes.uncached_tail.tokens, 40_000);
  });

  it("prices Opus 4.0/4.1 variants separately from Opus 4.5+", () => {
    assert.equal(getModelPricing("claude-opus-4-1-20250805")?.input, 15);
    assert.equal(getModelPricing("claude-opus-4-1-thinking")?.input, 15);
    assert.equal(getModelPricing("claude-opus-4-20250514")?.input, 15);
    assert.equal(getModelPricing("claude-opus-4-6")?.input, 5);
    assert.equal(getModelPricing("claude-opus-4-7")?.input, 5);
  });
});
