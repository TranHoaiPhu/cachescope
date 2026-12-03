import { analyzeSessions, SHORT_TTL_MS } from "./analyzer.ts";
import { formatDuration, formatPercent, formatReport, formatUsd } from "./format.ts";
import { discoverSessionFiles, parseDiscoveredFile } from "./parsers/discover.ts";
import type { ParsedSession, ParsedTurn } from "./types.ts";

// Minimal structural types matching @earendil-works/pi-coding-agent ExtensionAPI so
// cachescope stays zero-dependency when run as a standalone CLI.
interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

interface PiSessionEntry {
  type: string;
  id?: string;
  timestamp?: string;
  kind?: string;
  provider?: string;
  model?: string;
  usage?: PiUsage;
  message?: {
    role?: string;
    provider?: string;
    model?: string;
    responseModel?: string;
    timestamp?: number;
    usage?: PiUsage;
  };
}

interface PiExtensionContext {
  cwd: string;
  hasUI: boolean;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
  sessionManager: {
    getBranch(): PiSessionEntry[];
    getSessionId(): string;
    getSessionFile(): string | undefined;
  };
}

interface PiExtensionAPI {
  on(event: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown): void;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ): void;
}

const STATUS_KEY = "cachescope";

function branchToParsedSession(ctx: PiExtensionContext): ParsedSession {
  const entries = ctx.sessionManager.getBranch();
  const turns: ParsedTurn[] = [];

  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      turns.push({
        kind: "reset",
        timestampMs: entry.timestamp ? Date.parse(entry.timestamp) || 0 : 0,
        model: "",
        streamKey: "main",
      });
    } else if (entry.type === "usage" && entry.kind === "cache_warm" && entry.usage && entry.model) {
      turns.push({
        kind: "cache_warm",
        timestampMs: entry.timestamp ? Date.parse(entry.timestamp) || 0 : 0,
        model: entry.model,
        provider: entry.provider,
        streamKey: "main",
        usage: {
          input: entry.usage.input,
          output: entry.usage.output,
          cacheRead: entry.usage.cacheRead,
          cacheWrite: entry.usage.cacheWrite,
          cacheWrite1h: entry.usage.cacheWrite1h ?? 0,
          reportedCost: entry.usage.cost,
        },
      });
    } else if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const msg = entry.message;
      const usage = entry.message.usage;
      const model = msg.responseModel ?? msg.model ?? "unknown";
      turns.push({
        kind: "assistant",
        timestampMs: msg.timestamp ?? (entry.timestamp ? Date.parse(entry.timestamp) || 0 : 0),
        model,
        provider: msg.provider,
        streamKey: "main",
        usage: {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          cacheWrite1h: usage.cacheWrite1h ?? 0,
          reportedCost: usage.cost,
        },
      });
    }
  }

  return {
    source: "pi",
    sessionId: ctx.sessionManager.getSessionId(),
    filePath: ctx.sessionManager.getSessionFile() ?? "",
    project: ctx.cwd.split(/[\\/]/).filter(Boolean).pop() ?? "session",
    turns,
  };
}

function formatFooterStatus(session: ParsedSession, nowMs: number): string | undefined {
  const report = analyzeSessions([session]);
  if (report.turnsAnalyzed === 0) return undefined;

  let lastTs = 0;
  let lastTtlMs = SHORT_TTL_MS;
  for (let i = session.turns.length - 1; i >= 0; i--) {
    const turn = session.turns[i];
    if (turn && (turn.kind === "assistant" || turn.kind === "cache_warm") && turn.timestampMs > 0) {
      lastTs = turn.timestampMs;
      lastTtlMs = (turn.usage?.cacheWrite1h ?? 0) > 0 ? 60 * 60_000 : SHORT_TTL_MS;
      break;
    }
  }

  const parts = [`cache ${formatPercent(report.overallHitRate)}`];
  if (report.totalWastedCost > 0) {
    parts.push(`waste ${formatUsd(report.totalWastedCost)}`);
  }
  if (lastTs > 0) {
    const remaining = lastTs + lastTtlMs - nowMs;
    parts.push(remaining > 0 ? `ttl ${formatDuration(remaining)}` : "ttl cold");
  }
  return parts.join(" | ");
}

export default function cachescopeExtension(pi: PiExtensionAPI): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let activeCtx: PiExtensionContext | undefined;

  const refreshStatus = (ctx: PiExtensionContext): void => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS_KEY, formatFooterStatus(branchToParsedSession(ctx), Date.now()));
  };

  const stopTimer = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    refreshStatus(ctx);
    stopTimer();
    if (ctx.hasUI) {
      timer = setInterval(() => {
        if (activeCtx) refreshStatus(activeCtx);
      }, 15_000);
      timer.unref?.();
    }
  });

  pi.on("turn_end", (_event, ctx) => {
    activeCtx = ctx;
    refreshStatus(ctx);
  });

  pi.on("session_shutdown", () => {
    stopTimer();
    activeCtx = undefined;
  });

  pi.registerCommand("cache-audit", {
    description: "Audit prompt cache hits, waste causes, and 5m vs 1h TTL ROI (args: all | pi | claude-code | codex)",
    handler: async (args, ctx) => {
      const trimmed = args.trim().toLowerCase();
      if (trimmed === "all" || trimmed === "pi" || trimmed === "claude-code" || trimmed === "codex") {
        const source = trimmed === "all" ? "all" : trimmed;
        const files = discoverSessionFiles({ source });
        const sessions: ParsedSession[] = [];
        for (const file of files) {
          const parsed = parseDiscoveredFile(file);
          if (parsed) sessions.push(parsed);
        }
        const report = analyzeSessions(sessions, { topLimit: 5 }, files.length);
        ctx.ui.notify(formatReport(report, { color: false, topLimit: 5 }), "info");
        return;
      }

      const session = branchToParsedSession(ctx);
      const report = analyzeSessions([session], { topLimit: 5 }, 1);
      ctx.ui.notify(formatReport(report, { color: false, topLimit: 5 }), "info");
    },
  });
}
