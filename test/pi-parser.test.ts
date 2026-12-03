import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePiSessionContent } from "../src/parsers/pi.ts";

describe("parsePiSessionContent", () => {
  it("follows the active branch and ignores abandoned sibling branches", () => {
    const jsonl = [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-1", timestamp: "2026-11-01T10:00:00.000Z", cwd: "/repo/demo" }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-11-01T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: Date.parse("2026-11-01T10:00:05.000Z"),
          usage: {
            input: 10,
            output: 100,
            cacheRead: 0,
            cacheWrite: 60_000,
            cost: { input: 0.00003, output: 0.0015, cacheRead: 0, cacheWrite: 0.225, total: 0.22653 },
          },
        },
      }),
      // Abandoned branch off e1
      JSON.stringify({
        type: "message",
        id: "e-abandoned",
        parentId: "e1",
        timestamp: "2026-11-01T10:01:00.000Z",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5",
          timestamp: Date.parse("2026-11-01T10:01:00.000Z"),
          usage: { input: 60_000, output: 50, cacheRead: 0, cacheWrite: 0 },
        },
      }),
      // Active branch continues from e1 with cache_warm then turn 2
      JSON.stringify({
        type: "usage",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-11-01T10:04:30.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        usage: { input: 0, output: 1, cacheRead: 60_010, cacheWrite: 0 },
      }),
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-11-01T10:06:00.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          responseModel: "claude-sonnet-4-6-20260501",
          timestamp: Date.parse("2026-11-01T10:06:00.000Z"),
          usage: { input: 5, output: 80, cacheRead: 60_010, cacheWrite: 3_000 },
        },
      }),
    ].join("\n");

    const parsed = parsePiSessionContent(jsonl, "/tmp/pi-sess-1.jsonl");
    assert.ok(parsed);
    assert.equal(parsed.sessionId, "pi-sess-1");
    assert.equal(parsed.project, "demo");
    assert.equal(parsed.turns.length, 3);
    assert.equal(parsed.turns[0]?.kind, "assistant");
    assert.equal(parsed.turns[1]?.kind, "cache_warm");
    assert.equal(parsed.turns[2]?.model, "claude-sonnet-4-6-20260501");
    assert.equal(parsed.turns[0]?.usage?.reportedCost?.cacheWrite, 0.225);
  });

  it("emits reset markers for compaction entries", () => {
    const jsonl = [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-2", timestamp: "2026-11-01T10:00:00.000Z", cwd: "/repo/demo" }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-11-01T10:00:05.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 80_000 } },
      }),
      JSON.stringify({ type: "compaction", id: "c1", parentId: "a1", timestamp: "2026-11-01T10:01:00.000Z", summary: "..." }),
      JSON.stringify({
        type: "message",
        id: "a2",
        parentId: "c1",
        timestamp: "2026-11-01T10:01:05.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 20_000 } },
      }),
    ].join("\n");

    const parsed = parsePiSessionContent(jsonl, "/tmp/pi-sess-2.jsonl");
    assert.ok(parsed);
    assert.deepEqual(
      parsed.turns.map((t) => t.kind),
      ["assistant", "reset", "assistant"],
    );
  });
});
