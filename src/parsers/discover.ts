import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ParsedSession, SessionSource } from "../types.ts";
import { parseClaudeSessionFile } from "./claude.ts";
import { parseCodexSessionFile } from "./codex.ts";
import { parsePiSessionFile } from "./pi.ts";

export interface DiscoveredFile {
  filePath: string;
  source: SessionSource;
  mtimeMs: number;
}

export interface DiscoverOptions {
  /** Restrict discovery to one source, or "all". */
  source?: SessionSource | "all";
  /** Explicit files or directories to scan instead of default home locations. */
  paths?: string[];
  /** Include only files modified at or after this epoch ms. */
  sinceMs?: number;
  /** Override home directory (useful for tests). */
  homeDir?: string;
}

function collectJsonlFiles(dir: string, source: SessionSource, sinceMs: number | undefined, out: DiscoveredFile[]): void {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(fullPath, source, sinceMs, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stats = statSync(fullPath);
        if (sinceMs !== undefined && stats.mtimeMs < sinceMs) continue;
        out.push({ filePath: fullPath, source, mtimeMs: stats.mtimeMs });
      } catch {
        continue;
      }
    }
  }
}

/** Detect whether a standalone JSONL file belongs to Pi, Codex CLI, or Claude Code. */
export function detectSourceFromPath(filePath: string): SessionSource {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/.pi/") || normalized.includes("/pi-agent/")) {
    return "pi";
  }
  if (normalized.includes("/.codex/") || normalized.includes("/rollout-")) {
    return "codex";
  }
  return "claude-code";
}

export function discoverSessionFiles(options: DiscoverOptions = {}): DiscoveredFile[] {
  const sourceFilter = options.source ?? "all";
  const sinceMs = options.sinceMs;
  const files: DiscoveredFile[] = [];

  if (options.paths && options.paths.length > 0) {
    for (const rawPath of options.paths) {
      const target = resolve(rawPath);
      if (!existsSync(target)) continue;
      const stats = statSync(target);
      const inferredSource =
        sourceFilter === "all" ? detectSourceFromPath(target) : sourceFilter;
      if (stats.isDirectory()) {
        collectJsonlFiles(target, inferredSource, sinceMs, files);
      } else if (stats.isFile() && target.endsWith(".jsonl")) {
        if (sinceMs === undefined || stats.mtimeMs >= sinceMs) {
          files.push({ filePath: target, source: inferredSource, mtimeMs: stats.mtimeMs });
        }
      }
    }
  } else {
    const home = options.homeDir ?? homedir();
    if (sourceFilter === "all" || sourceFilter === "claude-code") {
      const claudeDir = process.env.CLAUDE_CONFIG_DIR
        ? join(process.env.CLAUDE_CONFIG_DIR, "projects")
        : join(home, ".claude", "projects");
      collectJsonlFiles(claudeDir, "claude-code", sinceMs, files);
    }
    if (sourceFilter === "all" || sourceFilter === "pi") {
      const piDir = process.env.PI_CODING_AGENT_DIR
        ? join(process.env.PI_CODING_AGENT_DIR, "sessions")
        : join(home, ".pi", "agent", "sessions");
      collectJsonlFiles(piDir, "pi", sinceMs, files);
    }
    if (sourceFilter === "all" || sourceFilter === "codex") {
      const codexDir = process.env.CODEX_HOME
        ? join(process.env.CODEX_HOME, "sessions")
        : join(home, ".codex", "sessions");
      collectJsonlFiles(codexDir, "codex", sinceMs, files);
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

export function parseDiscoveredFile(file: DiscoveredFile): ParsedSession | undefined {
  if (file.source === "pi") {
    return parsePiSessionFile(file.filePath) ?? parseClaudeSessionFile(file.filePath) ?? parseCodexSessionFile(file.filePath);
  }
  if (file.source === "codex") {
    return parseCodexSessionFile(file.filePath) ?? parseClaudeSessionFile(file.filePath) ?? parsePiSessionFile(file.filePath);
  }
  return parseClaudeSessionFile(file.filePath) ?? parsePiSessionFile(file.filePath) ?? parseCodexSessionFile(file.filePath);
}
