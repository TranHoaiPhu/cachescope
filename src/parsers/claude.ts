import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ParsedSession, ParsedTurn } from "../types.ts";

interface ClaudeCacheCreation {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: ClaudeCacheCreation;
}

interface ClaudeAssistantRecord {
  type?: string;
  subtype?: string;
  sessionId?: string;
  cwd?: string;
  timestamp?: string;
  isSidechain?: boolean;
  agentId?: string;
  uuid?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: ClaudeUsage;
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

function asNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Parse a Claude Code `.jsonl` transcript into chronological turns.
 *
 * Claude Code writes multiple streaming chunks with the same `message.id` as content blocks arrive.
 * Keeping the entry with the highest total token count per `(streamKey, message.id)` avoids
 * double-counting usage or producing false cache misses across chunk rows.
 */
export function parseClaudeSessionContent(content: string, filePath: string): ParsedSession | undefined {
  const lines = content.split(/\r?\n/);
  let sessionId = basename(filePath, ".jsonl");
  let cwd: string | undefined;

  // Preserve chronological placement while deduplicating chunks that share `message.id`.
  const turns: ParsedTurn[] = [];
  const messageIndexByKey = new Map<string, number>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let record: ClaudeAssistantRecord;
    try {
      record = JSON.parse(trimmed) as ClaudeAssistantRecord;
    } catch {
      continue;
    }

    if (typeof record.sessionId === "string" && record.sessionId.length > 0) {
      sessionId = record.sessionId;
    }
    if (!cwd && typeof record.cwd === "string" && record.cwd.length > 0) {
      cwd = record.cwd;
    }

    const streamKey = record.isSidechain
      ? `sidechain:${record.agentId ?? "sub"}`
      : "main";

    if (
      record.type === "system" &&
      (record.subtype === "compact_boundary" || record.subtype === "microcompact_boundary")
    ) {
      const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
      turns.push({
        kind: "reset",
        timestampMs: Number.isFinite(ts) ? ts : 0,
        model: "",
        streamKey,
      });
      continue;
    }

    if (record.type !== "assistant" || !record.message?.usage) continue;
    const usage = record.message.usage;
    const model = record.message.model;
    if (typeof model !== "string" || model.length === 0 || model === "<synthetic>") continue;

    const input = asNonNegative(usage.input_tokens);
    const output = asNonNegative(usage.output_tokens);
    const cacheRead = asNonNegative(usage.cache_read_input_tokens);
    const cacheWrite = asNonNegative(usage.cache_creation_input_tokens);
    const cacheWrite1h = asNonNegative(usage.cache_creation?.ephemeral_1h_input_tokens);
    if (input + cacheRead + cacheWrite <= 0) continue;

    const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
    const timestampMs = Number.isFinite(ts) ? ts : 0;

    const turn: ParsedTurn = {
      kind: "assistant",
      timestampMs,
      model,
      provider: "anthropic",
      streamKey,
      id: record.message.id ?? record.uuid,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        cacheWrite1h,
      },
    };

    const msgId = record.message.id;
    if (msgId) {
      const dedupeKey = `${streamKey}::${msgId}`;
      const existingIndex = messageIndexByKey.get(dedupeKey);
      if (existingIndex !== undefined) {
        const prev = turns[existingIndex];
        const prevScore =
          (prev?.usage?.input ?? 0) +
          (prev?.usage?.cacheRead ?? 0) +
          (prev?.usage?.cacheWrite ?? 0) +
          (prev?.usage?.output ?? 0);
        const nextScore = input + cacheRead + cacheWrite + output;
        if (nextScore >= prevScore) {
          turns[existingIndex] = turn;
        }
        continue;
      }
      messageIndexByKey.set(dedupeKey, turns.length);
    }

    turns.push(turn);
  }

  const hasAssistant = turns.some((t) => t.kind === "assistant");
  if (!hasAssistant) return undefined;

  return {
    source: "claude-code",
    sessionId,
    filePath,
    project: deriveProjectName(cwd, filePath),
    turns,
  };
}

export function parseClaudeSessionFile(filePath: string): ParsedSession | undefined {
  return parseClaudeSessionContent(readFileSync(filePath, "utf8"), filePath);
}
