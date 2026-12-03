import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ParsedSession, ParsedTurn } from "../types.ts";

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CodexRecord {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    session_id?: string;
    id?: string;
    cwd?: string;
    model?: string;
    model_provider?: string;
    info?: {
      last_token_usage?: CodexTokenUsage;
      total_token_usage?: CodexTokenUsage;
    } | null;
  };
}

function asNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function deriveProjectName(cwd: string | undefined, filePath: string): string {
  if (cwd && cwd.trim().length > 0) {
    const cleaned = cwd.replace(/[\\/]+$/, "");
    const leaf = basename(cleaned);
    if (leaf) return leaf;
  }
  return basename(dirname(filePath)) || "unknown";
}

/**
 * Parse an OpenAI Codex CLI session rollout `.jsonl` file.
 *
 * Codex logs `event_msg` records with `payload.type === "token_count"`. Because Codex may emit
 * repeated status snapshots with unchanged `total_token_usage.total_tokens`, only increases in
 * cumulative total tokens are recorded as distinct turns. In OpenAI usage accounting,
 * `input_tokens` includes `cached_input_tokens`, so uncached input is computed by subtraction.
 */
export function parseCodexSessionContent(content: string, filePath: string): ParsedSession | undefined {
  const lines = content.split(/\r?\n/);
  let sessionId = basename(filePath, ".jsonl");
  let cwd: string | undefined;
  let currentModel = "gpt-5";
  let provider = "openai";
  let lastCumulativeTotal = -1;

  const turns: ParsedTurn[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let record: CodexRecord;
    try {
      record = JSON.parse(trimmed) as CodexRecord;
    } catch {
      continue;
    }

    const payload = record.payload;
    if (!payload) continue;

    if (record.type === "session_meta") {
      if (typeof payload.session_id === "string" && payload.session_id.length > 0) {
        sessionId = payload.session_id;
      } else if (typeof payload.id === "string" && payload.id.length > 0) {
        sessionId = payload.id;
      }
      if (typeof payload.cwd === "string" && payload.cwd.length > 0) cwd = payload.cwd;
      if (typeof payload.model_provider === "string" && payload.model_provider.length > 0) {
        provider = payload.model_provider;
      }
      continue;
    }

    if (record.type === "turn_context") {
      if (typeof payload.model === "string" && payload.model.length > 0) {
        currentModel = payload.model;
      }
      if (!cwd && typeof payload.cwd === "string" && payload.cwd.length > 0) {
        cwd = payload.cwd;
      }
      continue;
    }

    if (record.type === "event_msg" && payload.type === "context_compacted") {
      const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
      turns.push({
        kind: "reset",
        timestampMs: Number.isFinite(ts) ? ts : 0,
        model: "",
        streamKey: "main",
      });
      continue;
    }

    if (record.type !== "event_msg" || payload.type !== "token_count" || !payload.info?.last_token_usage) {
      continue;
    }

    const totalInfo = payload.info.total_token_usage;
    const cumulativeTotal = asNonNegative(totalInfo?.total_tokens);
    if (cumulativeTotal > 0 && cumulativeTotal === lastCumulativeTotal) {
      continue;
    }
    if (cumulativeTotal > 0) {
      lastCumulativeTotal = cumulativeTotal;
    }

    const last = payload.info.last_token_usage;
    const totalInput = asNonNegative(last.input_tokens);
    const cacheRead = asNonNegative(last.cached_input_tokens);
    const cacheWrite = asNonNegative(last.cache_write_input_tokens);
    const uncachedInput = Math.max(0, totalInput - cacheRead - cacheWrite);
    const output = asNonNegative(last.output_tokens);

    if (uncachedInput + cacheRead + cacheWrite <= 0) continue;

    const ts = record.timestamp ? Date.parse(record.timestamp) : NaN;
    turns.push({
      kind: "assistant",
      timestampMs: Number.isFinite(ts) ? ts : 0,
      model: currentModel,
      provider,
      streamKey: "main",
      usage: {
        input: uncachedInput,
        output,
        cacheRead,
        cacheWrite,
        cacheWrite1h: 0,
      },
    });
  }

  if (!turns.some((t) => t.kind === "assistant")) return undefined;

  return {
    source: "codex",
    sessionId,
    filePath,
    project: deriveProjectName(cwd, filePath),
    turns,
  };
}

export function parseCodexSessionFile(filePath: string): ParsedSession | undefined {
  return parseCodexSessionContent(readFileSync(filePath, "utf8"), filePath);
}
