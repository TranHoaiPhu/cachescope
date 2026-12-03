import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import cachescopeExtension from "../src/pi-extension.ts";

describe("CLI and Pi extension", () => {
  it("audits a session file, emits JSON, and enforces --max-waste exit code", () => {
    const dir = mkdtempSync(join(tmpdir(), "cachescope-test-"));
    try {
      const file = join(dir, "session.jsonl");
      const lines = [
        JSON.stringify({
          type: "assistant",
          sessionId: "cli-1",
          cwd: "/proj/api",
          timestamp: "2026-11-01T10:00:00.000Z",
          message: {
            id: "m1",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 0, output_tokens: 50, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 0 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cli-1",
          cwd: "/proj/api",
          timestamp: "2026-11-01T10:12:00.000Z",
          message: {
            id: "m2",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 0, output_tokens: 50, cache_creation_input_tokens: 105_000, cache_read_input_tokens: 0 },
          },
        }),
      ].join("\n");
      writeFileSync(file, lines, "utf8");

      const out: string[] = [];
      const err: string[] = [];
      const code = runCli([file, "--json", "--max-waste", "0.10"], {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });

      assert.equal(code, 2);
      assert.equal(err.length, 0);
      const parsed = JSON.parse(out.join("\n")) as {
        sessionsAnalyzed: number;
        totalMissCount: number;
        causes: { ttl_expired: { count: number } };
      };
      assert.equal(parsed.sessionsAnalyzed, 1);
      assert.equal(parsed.totalMissCount, 1);
      assert.equal(parsed.causes.ttl_expired.count, 1);

      const textOut: string[] = [];
      const okCode = runCli([file, "--no-color", "--max-waste", "5.00"], {
        stdout: (s) => textOut.push(s),
        stderr: (s) => err.push(s),
      });
      assert.equal(okCode, 0);
      assert.match(textOut.join("\n"), /TTL expired/);
      assert.match(textOut.join("\n"), /5m vs 1h TTL Simulation/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers /cache-audit and updates Pi footer status cleanly", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    let commandHandler: ((args: string, ctx: unknown) => Promise<void> | void) | undefined;

    cachescopeExtension({
      on: (event, handler) => handlers.set(event, handler as (event: unknown, ctx: unknown) => unknown),
      registerCommand: (name, opts) => {
        assert.equal(name, "cache-audit");
        commandHandler = opts.handler as (args: string, ctx: unknown) => Promise<void> | void;
      },
    });

    const statuses: Array<string | undefined> = [];
    const notifications: string[] = [];
    const now = Date.now();
    const ctx = {
      cwd: "/repo/test-app",
      hasUI: true,
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      },
      sessionManager: {
        getSessionId: () => "pi-1",
        getSessionFile: () => undefined,
        getBranch: () => [
          {
            type: "message",
            timestamp: new Date(now - 60_000).toISOString(),
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              timestamp: now - 60_000,
              usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 50_000 },
            },
          },
          {
            type: "message",
            timestamp: new Date(now - 10_000).toISOString(),
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              timestamp: now - 10_000,
              usage: { input: 0, output: 10, cacheRead: 50_000, cacheWrite: 2_000 },
            },
          },
        ],
      },
    };

    handlers.get("session_start")?.({}, ctx);
    assert.ok(statuses.length >= 1);
    assert.match(statuses[0] ?? "", /^cache \d+\.\d% \| ttl /);

    await commandHandler?.("", ctx);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0] ?? "", /cachescope/);

    handlers.get("session_shutdown")?.({}, ctx);
  });
});
