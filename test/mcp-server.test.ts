import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { handleMcpRequest } from "../src/mcp-server.ts";

describe("MCP stdio server protocol", () => {
  it("handles initialize, tools/list, and tools/call for audit_prompt_cache and diagnose_cache_misses", () => {
    const init = handleMcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.ok(init);
    assert.equal((init.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "cachescope");

    const initLegacy = handleMcpRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    assert.equal((initLegacy?.result as { protocolVersion: string }).protocolVersion, "2024-11-05");

    const list = handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(list);
    const tools = (
      list.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }
    ).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["audit_prompt_cache", "diagnose_cache_misses"],
    );
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));

    // Notification without id produces null
    assert.equal(handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    const dir = mkdtempSync(join(tmpdir(), "cachescope-mcp-"));
    try {
      const file = join(dir, "session.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({
            type: "assistant",
            sessionId: "mcp-1",
            cwd: "/work/web",
            timestamp: "2026-11-01T10:00:00.000Z",
            message: {
              id: "m1",
              model: "claude-opus-4-6",
              usage: { input_tokens: 0, output_tokens: 20, cache_creation_input_tokens: 120_000, cache_read_input_tokens: 0 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "mcp-1",
            cwd: "/work/web",
            timestamp: "2026-11-01T10:15:00.000Z",
            message: {
              id: "m2",
              model: "claude-opus-4-6",
              usage: { input_tokens: 0, output_tokens: 20, cache_creation_input_tokens: 125_000, cache_read_input_tokens: 0 },
            },
          }),
        ].join("\n"),
        "utf8",
      );

      const audit = handleMcpRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "audit_prompt_cache", arguments: { paths: [file] } },
      });
      assert.ok(audit);
      const auditResult = audit.result as {
        content: Array<{ text: string }>;
        structuredContent: { totalMissCount: number; ttlSimulation: { recommendedTtl: string } };
      };
      assert.equal(auditResult.structuredContent.totalMissCount, 1);
      assert.equal(auditResult.structuredContent.ttlSimulation.recommendedTtl, "1h");
      assert.match(auditResult.content[0]?.text ?? "", /Recommendations:/);

      const diag = handleMcpRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "diagnose_cache_misses", arguments: { paths: [file], limit: 5 } },
      });
      assert.ok(diag);
      const diagResult = diag.result as { content: Array<{ text: string }> };
      assert.match(diagResult.content[0]?.text ?? "", /ttl_expired/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
