import { createInterface } from "node:readline";
import { analyzeSessions, LONG_TTL_MS, SHORT_TTL_MS } from "./analyzer.ts";
import { parseSince } from "./cli.ts";
import { formatDuration, formatPercent, formatReport, formatTokens, formatUsd } from "./format.ts";
import { discoverSessionFiles, parseDiscoveredFile } from "./parsers/discover.ts";
import type { ParsedSession, SessionSource } from "./types.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolCallArgs {
  source?: string;
  since?: string;
  project?: string;
  top?: number;
  limit?: number;
  ttl?: string;
  paths?: string[];
}

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "cachescope", version: "0.2.0" };

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TOOLS = [
  {
    name: "audit_prompt_cache",
    description:
      "Audit local Claude Code, Pi, and Codex CLI session transcripts for prompt cache hit rate, dollar waste by root cause (ttl_expired, prefix_mutation, uncached_tail, model_switch), and 5m vs 1h TTL break-even ROI.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["all", "claude-code", "pi", "codex"],
          description: "Session source to scan (default: all)",
        },
        since: {
          type: "string",
          description: "Only scan files modified since relative duration (e.g. 24h, 7d, 30d) or ISO date",
        },
        project: {
          type: "string",
          description: "Filter sessions by project name substring",
        },
        top: {
          type: "number",
          description: "Max top projects and misses to return (default: 5)",
        },
        ttl: {
          type: "string",
          enum: ["5m", "1h"],
          description: "Default assumed cache TTL (default: 5m)",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit session file or directory paths",
        },
      },
    },
  },
  {
    name: "diagnose_cache_misses",
    description:
      "Return the largest individual prompt cache misses across Claude Code, Pi, and Codex sessions along with concrete remediation recommendations.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["all", "claude-code", "pi", "codex"],
          description: "Session source to scan (default: all)",
        },
        since: {
          type: "string",
          description: "Time window (e.g. 24h, 7d, 30d)",
        },
        project: {
          type: "string",
          description: "Filter by project substring",
        },
        limit: {
          type: "number",
          description: "Number of largest misses to return (default: 10)",
        },
      },
    },
  },
] as const;

function parseSource(raw: unknown): SessionSource | "all" {
  if (raw === "claude-code" || raw === "pi" || raw === "codex" || raw === "all") return raw;
  return "all";
}

function loadSessions(args: McpToolCallArgs): { sessions: ParsedSession[]; scannedFiles: number } {
  const sinceMs = typeof args.since === "string" && args.since.trim() ? parseSince(args.since) : undefined;
  const discovered = discoverSessionFiles({
    source: parseSource(args.source),
    sinceMs,
    paths: Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : undefined,
  });

  const projectFilter = typeof args.project === "string" && args.project.trim() ? args.project.toLowerCase() : undefined;
  const sessions: ParsedSession[] = [];
  for (const file of discovered) {
    const parsed = parseDiscoveredFile(file);
    if (!parsed) continue;
    if (projectFilter && !parsed.project.toLowerCase().includes(projectFilter)) continue;
    sessions.push(parsed);
  }
  return { sessions, scannedFiles: discovered.length };
}

function buildRecommendations(report: ReturnType<typeof analyzeSessions>): string[] {
  const recs: string[] = [];
  if (report.ttlSimulation.savings1hVs5m > 0.05) {
    recs.push(
      `Switch Claude sessions to 1h cache TTL (e.g. PI_CACHE_RETENTION=long): projected savings ~${formatUsd(report.ttlSimulation.savings1hVs5m)} across ${report.ttlSimulation.avoidableMisses} pauses in the 5m..1h window.`,
    );
  }
  if (report.causes.uncached_tail.cost > 0.05) {
    recs.push(
      `Uncached tail cost ${formatUsd(report.causes.uncached_tail.cost)} (${report.causes.uncached_tail.count} turns): check whether a proxy/gateway strips cache_control blocks on recent messages or if message-level cache breakpoints are disabled.`,
    );
  }
  if (report.causes.prefix_mutation.cost > 0.05) {
    recs.push(
      `In-TTL prefix mutations cost ${formatUsd(report.causes.prefix_mutation.cost)} (${report.causes.prefix_mutation.count} turns): avoid dynamic timestamps in system prompts, frequent mid-session MCP tool changes, or rewriting earlier turns.`,
    );
  }
  if (report.causes.model_switch.cost > 0.05) {
    recs.push(
      `Mid-session model switches cost ${formatUsd(report.causes.model_switch.cost)} (${report.causes.model_switch.count} turns): start a fresh session or compact before switching models on large contexts.`,
    );
  }
  if (recs.length === 0) {
    recs.push("Prompt cache health looks strong; no major waste patterns detected in this window.");
  }
  return recs;
}

export function handleMcpRequest(request: JsonRpcRequest): Record<string, unknown> | null {
  const { id, method, params } = request;
  // Notifications (no id) require no response.
  if (id === undefined) return null;

  if (method === "initialize") {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
    const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    const toolArgs = (params?.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as McpToolCallArgs;

    try {
      if (toolName === "audit_prompt_cache") {
        const { sessions, scannedFiles } = loadSessions(toolArgs);
        const topLimit = typeof toolArgs.top === "number" && toolArgs.top >= 1 ? Math.floor(toolArgs.top) : 5;
        const defaultTtlMs = toolArgs.ttl === "1h" ? LONG_TTL_MS : SHORT_TTL_MS;
        const report = analyzeSessions(sessions, { topLimit, defaultTtlMs }, scannedFiles);
        const text = `${formatReport(report, { color: false, topLimit })}\n\nRecommendations:\n${buildRecommendations(report)
          .map((r) => `- ${r}`)
          .join("\n")}`;
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text }], structuredContent: report },
        };
      }

      if (toolName === "diagnose_cache_misses") {
        const { sessions, scannedFiles } = loadSessions(toolArgs);
        const limit = typeof toolArgs.limit === "number" && toolArgs.limit >= 1 ? Math.floor(toolArgs.limit) : 10;
        const report = analyzeSessions(sessions, { topLimit: limit }, scannedFiles);
        const lines = [
          `Hit rate: ${formatPercent(report.overallHitRate)} | Waste: ${formatUsd(report.totalWastedCost)} (${report.totalMissCount} misses across ${report.sessionsAnalyzed} sessions)`,
          "",
          ...report.recentMisses.map(
            (m, idx) =>
              `${idx + 1}. [${m.source}] ${m.project} | ${m.cause} | ${formatTokens(m.missedTokens)} tok (${formatUsd(m.wastedCost)}) | idle ${formatDuration(m.idleMs)} | ${m.model}`,
          ),
          "",
          "Recommendations:",
          ...buildRecommendations(report).map((r) => `- ${r}`),
        ];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              misses: report.recentMisses,
              causes: report.causes,
              ttlSimulation: report.ttlSimulation,
              recommendations: buildRecommendations(report),
            },
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

/** Run cachescope as a line-delimited JSON-RPC 2.0 stdio MCP server. */
export function startMcpServer(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const response = handleMcpRequest(request);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}
