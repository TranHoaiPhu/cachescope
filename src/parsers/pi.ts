import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ParsedSession, ParsedTurn, TurnUsage } from "../types.ts";

interface PiCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cost?: PiCost;
}

interface PiRecord {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  cwd?: string;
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
    stopReason?: string;
    usage?: PiUsage;
  };
}

function asNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function extractUsage(raw: PiUsage | undefined): TurnUsage | undefined {
  if (!raw) return undefined;
  const input = asNonNegative(raw.input);
  const output = asNonNegative(raw.output);
  const cacheRead = asNonNegative(raw.cacheRead);
  const cacheWrite = asNonNegative(raw.cacheWrite);
  const cacheWrite1h = asNonNegative(raw.cacheWrite1h);
  if (input + cacheRead + cacheWrite <= 0) return undefined;

  const cost = raw.cost;
  const hasReportedCost =
    cost !== undefined &&
    (asNonNegative(cost.input) > 0 ||
      asNonNegative(cost.cacheRead) > 0 ||
      asNonNegative(cost.cacheWrite) > 0 ||
      asNonNegative(cost.total) > 0);

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    ...(hasReportedCost
      ? {
          reportedCost: {
            input: asNonNegative(cost.input),
            output: asNonNegative(cost.output),
            cacheRead: asNonNegative(cost.cacheRead),
            cacheWrite: asNonNegative(cost.cacheWrite),
            total: asNonNegative(cost.total),
          },
        }
      : {}),
  };
}

function deriveProjectName(cwd: string | undefined, filePath: string): string {
  if (cwd && cwd.trim().length > 0) {
    const cleaned = cwd.replace(/[\\/]+$/, "");
    const leaf = basename(cleaned);
    if (leaf) return leaf;
  }
  const parent = basename(dirname(filePath));
  return parent || "unknown";
}

/**
 * Parse a Pi coding-agent `.jsonl` session file.
 *
 * Pi stores sessions as an append-only tree (`id` -> `parentId`). Walking from the latest leaf back
 * to the root reconstructs the active branch so discarded branches do not create false misses.
 */
export function parsePiSessionContent(content: string, filePath: string): ParsedSession | undefined {
  const lines = content.split(/\r?\n/);
  let sessionId = basename(filePath, ".jsonl");
  let cwd: string | undefined;

  const entries: PiRecord[] = [];
  const byId = new Map<string, PiRecord>();
  let lastLeafId: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let record: PiRecord;
    try {
      record = JSON.parse(trimmed) as PiRecord;
    } catch {
      continue;
    }

    if (record.type === "session") {
      if (typeof record.id === "string" && record.id.length > 0) sessionId = record.id;
      if (typeof record.cwd === "string" && record.cwd.length > 0) cwd = record.cwd;
      continue;
    }

    entries.push(record);
    if (typeof record.id === "string" && record.id.length > 0) {
      byId.set(record.id, record);
      lastLeafId = record.id;
    }
  }

  // Reconstruct the active branch when parent links are present; fall back to linear order for v1 files.
  let ordered: PiRecord[];
  if (lastLeafId && byId.size > 0) {
    const branch: PiRecord[] = [];
    const seen = new Set<string>();
    let current: PiRecord | undefined = byId.get(lastLeafId);
    while (current && (!current.id || !seen.has(current.id))) {
      if (current.id) seen.add(current.id);
      branch.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    branch.reverse();
    ordered = branch;
  } else {
    ordered = entries;
  }

  const turns: ParsedTurn[] = [];
  for (const record of ordered) {
    if (record.type === "compaction" || record.type === "branch_summary") {
      const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
      turns.push({
        kind: "reset",
        timestampMs: Number.isFinite(ts) ? ts : 0,
        model: "",
        streamKey: "main",
      });
      continue;
    }

    if (record.type === "usage" && record.kind === "cache_warm") {
      const usage = extractUsage(record.usage);
      if (!usage || !record.model) continue;
      const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
      turns.push({
        kind: "cache_warm",
        timestampMs: Number.isFinite(ts) ? ts : 0,
        model: record.model,
        provider: record.provider,
        usage,
        streamKey: "main",
        id: record.id,
      });
      continue;
    }

    if (record.type === "message" && record.message?.role === "assistant") {
      const msg = record.message;
      const usage = extractUsage(msg.usage);
      const model = msg.responseModel ?? msg.model;
      if (!usage || !model) continue;

      const parsedEntryTs = record.timestamp ? Date.parse(record.timestamp) : NaN;
      const timestampMs =
        typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) && msg.timestamp > 0
          ? msg.timestamp
          : Number.isFinite(parsedEntryTs)
            ? parsedEntryTs
            : 0;

      turns.push({
        kind: "assistant",
        timestampMs,
        model,
        provider: msg.provider,
        usage,
        streamKey: "main",
        id: record.id,
      });
    }
  }

  const hasAssistant = turns.some((t) => t.kind === "assistant");
  if (!hasAssistant) return undefined;

  return {
    source: "pi",
    sessionId,
    filePath,
    project: deriveProjectName(cwd, filePath),
    turns,
  };
}

export function parsePiSessionFile(filePath: string): ParsedSession | undefined {
  return parsePiSessionContent(readFileSync(filePath, "utf8"), filePath);
}
