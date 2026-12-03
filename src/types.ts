export type SessionSource = "claude-code" | "pi" | "codex";

export type CacheMissCause =
  | "ttl_expired"
  | "model_switch"
  | "prefix_mutation"
  | "uncached_tail";

export type TtlTier = "5m" | "1h";

export interface ModelPricing {
  /** Input token price in USD per 1M tokens. */
  input: number;
  /** Output token price in USD per 1M tokens. */
  output: number;
  /** Prompt cache read price in USD per 1M tokens. */
  cacheRead: number;
  /** 5-minute ephemeral cache write price in USD per 1M tokens. */
  cacheWrite5m: number;
  /** 1-hour extended cache write price in USD per 1M tokens. */
  cacheWrite1h: number;
}

export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Subset of `cacheWrite` billed at the 1-hour tier when reported. */
  cacheWrite1h: number;
  /** Provider-reported or precomputed cost breakdown when present in the log. */
  reportedCost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface ParsedTurn {
  kind: "assistant" | "cache_warm" | "reset";
  timestampMs: number;
  model: string;
  provider?: string;
  usage?: TurnUsage;
  /** Identifies the logical stream inside a file (e.g. main vs sidechain). */
  streamKey: string;
  /** Optional turn or message identifier for diagnostics. */
  id?: string;
}

export interface ParsedSession {
  source: SessionSource;
  sessionId: string;
  filePath: string;
  project: string;
  turns: ParsedTurn[];
}

export interface CacheMissEvent {
  sessionId: string;
  source: SessionSource;
  project: string;
  timestampMs: number;
  model: string;
  previousModel: string;
  cause: CacheMissCause;
  missedTokens: number;
  wastedCost: number;
  idleMs: number;
  promptTokens: number;
  cacheReadTokens: number;
}

export interface TtlSimulation {
  /** Observed spend on prompt tokens (input + cacheRead + cacheWrite) under actual logs. */
  observedPromptCost: number;
  /** Simulated prompt cost if every cache write used 5m TTL (1.25x write). */
  simulated5mCost: number;
  /** Simulated prompt cost if every cache write used 1h TTL (2.0x write). */
  simulated1hCost: number;
  /** Positive means 1h TTL would have saved money vs 5m TTL. */
  savings1hVs5m: number;
  /** Misses that fell in the (5m, 1h] idle window and would have been avoided by 1h TTL. */
  avoidableMisses: number;
  /** Tokens re-billed in the (5m, 1h] idle window. */
  avoidableMissedTokens: number;
  recommendedTtl: TtlTier;
}

export interface ModelSummary {
  model: string;
  turns: number;
  promptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hitRate: number;
  missCount: number;
  missedTokens: number;
  wastedCost: number;
  savedCost: number;
}

export interface ProjectSummary {
  project: string;
  sessions: number;
  turns: number;
  hitRate: number;
  missCount: number;
  missedTokens: number;
  wastedCost: number;
  savedCost: number;
}

export interface SessionSummary {
  sessionId: string;
  source: SessionSource;
  project: string;
  filePath: string;
  startedAtMs: number;
  turns: number;
  promptTokens: number;
  cacheReadTokens: number;
  hitRate: number;
  missCount: number;
  missedTokens: number;
  wastedCost: number;
  savedCost: number;
  causes: Record<CacheMissCause, { count: number; tokens: number; cost: number }>;
}

export interface AuditReport {
  scannedFiles: number;
  sessionsAnalyzed: number;
  turnsAnalyzed: number;
  totalPromptTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  overallHitRate: number;
  totalMissCount: number;
  totalMissedTokens: number;
  totalWastedCost: number;
  totalSavedCost: number;
  causes: Record<CacheMissCause, { count: number; tokens: number; cost: number }>;
  ttlSimulation: TtlSimulation;
  byModel: ModelSummary[];
  byProject: ProjectSummary[];
  topSessions: SessionSummary[];
  recentMisses: CacheMissEvent[];
}

export interface AuditOptions {
  /** Cache misses at or below this token count are treated as breakpoint noise. */
  noiseFloorTokens?: number;
  /** Assumed default short TTL in ms when a turn does not report 1h cache creation. */
  defaultTtlMs?: number;
  /** Maximum number of worst sessions to include in `topSessions`. */
  topLimit?: number;
}
