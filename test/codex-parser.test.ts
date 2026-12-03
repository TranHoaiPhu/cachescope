import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCodexSessionContent } from "../src/parsers/codex.ts";

describe("parseCodexSessionContent", () => {
  it("subtracts cached_input_tokens from input_tokens and deduplicates repeated token_count snapshots", () => {
    const jsonl = [
      JSON.stringify({
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "session_meta",
        payload: { session_id: "codex-1", cwd: "/work/backend", model_provider: "openai" },
      }),
      JSON.stringify({
        timestamp: "2026-11-01T10:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4", cwd: "/work/backend" },
      }),
      JSON.stringify({
        timestamp: "2026-11-01T10:00:10.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 14_000, cached_input_tokens: 9_600, cache_write_input_tokens: 0, output_tokens: 600, total_tokens: 14_600 },
            total_token_usage: { input_tokens: 14_000, cached_input_tokens: 9_600, output_tokens: 600, total_tokens: 14_600 },
          },
        },
      }),
      // Duplicate status ping with unchanged cumulative total_tokens
      JSON.stringify({
        timestamp: "2026-11-01T10:00:12.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 14_000, cached_input_tokens: 9_600, cache_write_input_tokens: 0, output_tokens: 600, total_tokens: 14_600 },
            total_token_usage: { input_tokens: 14_000, cached_input_tokens: 9_600, output_tokens: 600, total_tokens: 14_600 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-01T10:01:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 20_000, cached_input_tokens: 14_000, cache_write_input_tokens: 0, output_tokens: 400, total_tokens: 20_400 },
            total_token_usage: { input_tokens: 34_000, cached_input_tokens: 23_600, output_tokens: 1_000, total_tokens: 35_000 },
          },
        },
      }),
    ].join("\n");

    const parsed = parseCodexSessionContent(jsonl, "/tmp/rollout-1.jsonl");
    assert.ok(parsed);
    assert.equal(parsed.source, "codex");
    assert.equal(parsed.sessionId, "codex-1");
    assert.equal(parsed.project, "backend");
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0]?.model, "gpt-5.4");
    assert.equal(parsed.turns[0]?.usage?.input, 4_400);
    assert.equal(parsed.turns[0]?.usage?.cacheRead, 9_600);
    assert.equal(parsed.turns[1]?.usage?.input, 6_000);
    assert.equal(parsed.turns[1]?.usage?.cacheRead, 14_000);
  });
});
