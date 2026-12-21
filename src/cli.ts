#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { analyzeSessions, DEFAULT_NOISE_FLOOR_TOKENS, LONG_TTL_MS, SHORT_TTL_MS } from "./analyzer.ts";
import { formatReport } from "./format.ts";
import { startMcpServer } from "./mcp-server.ts";
import { discoverSessionFiles, parseDiscoveredFile } from "./parsers/discover.ts";
import type { ParsedSession, SessionSource } from "./types.ts";

export interface CliArgs {
  source: SessionSource | "all";
  sinceMs?: number;
  project?: string;
  paths: string[];
  top: number;
  ttlMs: number;
  noiseFloor: number;
  json: boolean;
  mcp: boolean;
  noColor: boolean;
  maxWaste?: number;
  help: boolean;
  version: boolean;
}

const VERSION = "0.2.0";

const HELP_TEXT = `cachescope v${VERSION}
Prompt cache forensics, waste attribution, and 5m vs 1h TTL break-even analysis
for Claude Code, Pi, and OpenAI Codex CLI sessions.

Usage:
  cachescope [paths...] [options]

Options:
  --source <claude-code|pi|codex|all>  Session source to scan (default: all)
  --since <duration|date>              Only scan files modified since (e.g. 24h, 7d, 30d, 2026-11-01)
  --project <substring>                Filter sessions by project name
  --top <n>                            Number of top projects/misses to display (default: 5)
  --ttl <5m|1h>                        Default assumed cache TTL (default: 5m)
  --noise-floor <tokens>               Ignore misses <= tokens (default: ${DEFAULT_NOISE_FLOOR_TOKENS})
  --max-waste <usd>                    Exit with code 2 if total cache waste exceeds USD
  --json                               Emit full report as JSON
  --mcp                                Run as a stdio MCP server
  --no-color                           Disable ANSI colors
  -v, --version                        Print version
  -h, --help                           Show this help

Examples:
  npx cachescope
  npx cachescope --source claude-code --since 7d
  npx cachescope --source codex --since 30d
  npx cachescope --source pi --json
  npx cachescope --mcp
`;

export function parseSince(value: string, nowMs: number = Date.now()): number {
  const rel = value.trim().match(/^(\d+)([mhdw])$/i);
  if (rel) {
    const amount = Number.parseInt(rel[1]!, 10);
    const unit = rel[2]!.toLowerCase();
    const mult =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 7 * 86_400_000;
    return nowMs - amount * mult;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --since value: ${value}`);
  }
  return parsed;
}

export function parseCliArgs(argv: readonly string[], nowMs: number = Date.now()): CliArgs {
  const args: CliArgs = {
    source: "all",
    paths: [],
    top: 5,
    ttlMs: SHORT_TTL_MS,
    noiseFloor: DEFAULT_NOISE_FLOOR_TOKENS,
    json: false,
    mcp: false,
    noColor: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      args.help = true;
    } else if (token === "-v" || token === "--version") {
      args.version = true;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--mcp") {
      args.mcp = true;
    } else if (token === "--no-color") {
      args.noColor = true;
    } else if (token === "--source") {
      const val = argv[++i];
      if (val !== "claude-code" && val !== "pi" && val !== "codex" && val !== "all") {
        throw new Error(`Invalid --source value: ${val ?? ""}`);
      }
      args.source = val;
    } else if (token === "--since") {
      const val = argv[++i];
      if (!val) throw new Error("--since requires a value");
      args.sinceMs = parseSince(val, nowMs);
    } else if (token === "--project") {
      const val = argv[++i];
      if (!val) throw new Error("--project requires a value");
      args.project = val;
    } else if (token === "--top") {
      const val = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(val) || val < 1) throw new Error("--top must be a positive integer");
      args.top = val;
    } else if (token === "--ttl") {
      const val = argv[++i];
      if (val === "5m") args.ttlMs = SHORT_TTL_MS;
      else if (val === "1h") args.ttlMs = LONG_TTL_MS;
      else throw new Error(`Invalid --ttl value: ${val ?? ""} (expected 5m or 1h)`);
    } else if (token === "--noise-floor") {
      const val = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(val) || val < 0) throw new Error("--noise-floor must be a non-negative integer");
      args.noiseFloor = val;
    } else if (token === "--max-waste") {
      const val = Number.parseFloat(argv[++i] ?? "");
      if (!Number.isFinite(val) || val < 0) throw new Error("--max-waste must be a non-negative number");
      args.maxWaste = val;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      args.paths.push(token);
    }
  }

  return args;
}

export function runCli(
  argv: readonly string[],
  io: {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    isTty?: boolean;
  } = {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
    isTty: process.stdout.isTTY,
  },
): number {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    io.stderr(`cachescope: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (args.help) {
    io.stdout(HELP_TEXT.trimEnd());
    return 0;
  }
  if (args.version) {
    io.stdout(VERSION);
    return 0;
  }
  if (args.mcp) {
    startMcpServer();
    return 0;
  }

  const discovered = discoverSessionFiles({
    source: args.source,
    sinceMs: args.sinceMs,
    paths: args.paths.length > 0 ? args.paths : undefined,
  });

  const sessions: ParsedSession[] = [];
  for (const file of discovered) {
    const parsed = parseDiscoveredFile(file);
    if (!parsed) continue;
    if (
      args.project &&
      !parsed.project.toLowerCase().includes(args.project.toLowerCase())
    ) {
      continue;
    }
    sessions.push(parsed);
  }

  const report = analyzeSessions(
    sessions,
    {
      noiseFloorTokens: args.noiseFloor,
      defaultTtlMs: args.ttlMs,
      topLimit: args.top,
    },
    discovered.length,
  );

  if (args.json) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    const color = !args.noColor && !process.env.NO_COLOR && Boolean(io.isTty);
    io.stdout(formatReport(report, { color, topLimit: args.top }));
  }

  if (args.maxWaste !== undefined && report.totalWastedCost > args.maxWaste) {
    return 2;
  }
  return 0;
}

// Run only when invoked directly as the CLI binary (handles symlinks, npx, and Windows paths).
function isDirectCliInvocation(): boolean {
  if (typeof process === "undefined" || !process.argv[1]) return false;
  try {
    const entryPath = realpathSync(process.argv[1]);
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    if (entryPath.toLowerCase() === selfPath.toLowerCase()) return true;
  } catch {
    // Fall back to path suffix matching when argv[1] is virtual or unresolvable.
  }
  const lower = process.argv[1].toLowerCase();
  return (
    lower.endsWith("cli.js") ||
    lower.endsWith("cli.ts") ||
    lower.endsWith("cachescope") ||
    lower.endsWith("cachescope.js") ||
    lower.endsWith("cachescope.cmd")
  );
}

if (isDirectCliInvocation()) {
  process.exitCode = runCli(process.argv.slice(2));
}
