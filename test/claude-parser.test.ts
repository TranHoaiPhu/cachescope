import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseClaudeSessionContent } from "../src/parsers/claude.ts";

describe("parseClaudeSessionContent", () => {
  it("deduplicates streaming chunks sharing the same message.id", () => {
    const jsonl = [
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-1",
        cwd: "/work/my-app",
        timestamp: "2026-11-01T10:00:00.000Z",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 50_000, cache_read_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-1",
        cwd: "/work/my-app",
        timestamp: "2026-11-01T10:00:02.000Z",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 100, output_tokens: 420, cache_creation_input_tokens: 50_000, cache_read_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-1",
        cwd: "/work/my-app",
        timestamp: "2026-11-01T10:01:00.000Z",
        message: {
          id: "msg_02",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 50,
            output_tokens: 200,
            cache_creation_input_tokens: 2_000,
            cache_read_input_tokens: 50_100,
            cache_creation: { ephemeral_1h_input_tokens: 2_000 },
          },
        },
      }),
    ].join("\n");

    const parsed = parseClaudeSessionContent(jsonl, "/tmp/sess-1.jsonl");
    assert.ok(parsed);
    assert.equal(parsed.sessionId, "sess-1");
    assert.equal(parsed.project, "my-app");
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0]?.usage?.output, 420);
    assert.equal(parsed.turns[1]?.usage?.cacheWrite1h, 2_000);
  });

  it("separates sidechain subagent turns and recognizes compact boundaries", () => {
    const jsonl = [
      "not valid json",
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-2",
        timestamp: "2026-11-01T10:00:00.000Z",
        isSidechain: false,
        message: {
          id: "m1",
          model: "claude-opus-4-6",
          usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 80_000, cache_read_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-2",
        timestamp: "2026-11-01T10:00:10.000Z",
        isSidechain: true,
        agentId: "agent-a",
        message: {
          id: "m-sub",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-11-01T10:02:00.000Z",
        isSidechain: false,
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-2",
        timestamp: "2026-11-01T10:02:05.000Z",
        message: {
          id: "m-synth",
          model: "<synthetic>",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      }),
    ].join("\n");

    const parsed = parseClaudeSessionContent(jsonl, "/tmp/sess-2.jsonl");
    assert.ok(parsed);
    assert.equal(parsed.turns.length, 3);
    assert.equal(parsed.turns[0]?.streamKey, "main");
    assert.equal(parsed.turns[1]?.streamKey, "sidechain:agent-a");
    assert.equal(parsed.turns[2]?.kind, "reset");
  });
});
