import { getModelPricing, normalizeModelName, supportsAnthropicTtlTiers } from "./pricing.ts";
import type {
  AuditOptions,
  AuditReport,
  CacheMissCause,
  CacheMissEvent,
  ModelPricing,
  ModelSummary,
  ParsedSession,
  ParsedTurn,
  ProjectSummary,
  SessionSummary,
  TtlSimulation,
  TurnUsage,
} from "./types.ts";

export const DEFAULT_NOISE_FLOOR_TOKENS: number = 1024;
export const SHORT_TTL_MS: number = 5 * 60 * 1000;
export const LONG_TTL_MS: number = 60 * 60 * 1000;

interface StreamState {
  promptTokens: number;
  cachedTokens: number;
  model: string;
  normalizedModel: string;
  timestampMs: number;
  ttlMs: number;
  reportedCache: boolean;
  reportedCacheWrite: boolean;
}

function emptyCauses(): Record<CacheMissCause, { count: number; tokens: number; cost: number }> {
  return {
    ttl_expired: { count: 0, tokens: 0, cost: 0 },
    prefix_mutation: { count: 0, tokens: 0, cost: 0 },
    uncached_tail: { count: 0, tokens: 0, cost: 0 },
    model_switch: { count: 0, tokens: 0, cost: 0 },
  };
}

function computeObservedPromptCost(usage: TurnUsage, pricing: ModelPricing | undefined): number {
  if (usage.reportedCost) {
    return usage.reportedCost.input + usage.reportedCost.cacheRead + usage.reportedCost.cacheWrite;
  }
  if (!pricing) return 0;
  const write1h = Math.min(usage.cacheWrite, usage.cacheWrite1h);
  const write5m = Math.max(0, usage.cacheWrite - write1h);
  return (
    (usage.input * pricing.input +
      usage.cacheRead * pricing.cacheRead +
      write5m * pricing.cacheWrite5m +
      write1h * pricing.cacheWrite1h) /
    1_000_000
  );
}

function computeMissWastedCost(
  usage: TurnUsage,
  missedTokens: number,
  pricing: ModelPricing | undefined,
): number {
  const paidTokens = usage.input + usage.cacheWrite;
  if (usage.reportedCost) {
    const paidPerToken =
      paidTokens > 0
        ? (usage.reportedCost.input + usage.reportedCost.cacheWrite) / paidTokens
        : 0;
    const readPerToken =
      usage.cacheRead > 0
        ? usage.reportedCost.cacheRead / usage.cacheRead
        : (pricing?.cacheRead ?? 0) / 1_000_000;
    return missedTokens * Math.max(0, paidPerToken - readPerToken);
  }
  if (!pricing) return 0;
  const write1h = Math.min(usage.cacheWrite, usage.cacheWrite1h);
  const write5m = Math.max(0, usage.cacheWrite - write1h);
  const paidCost =
    (usage.input * pricing.input +
      write5m * pricing.cacheWrite5m +
      write1h * pricing.cacheWrite1h) /
    1_000_000;
  const paidPerToken = paidTokens > 0 ? paidCost / paidTokens : pricing.input / 1_000_000;
  const readPerToken = pricing.cacheRead / 1_000_000;
  return missedTokens * Math.max(0, paidPerToken - readPerToken);
}

function computeTurnSavedCost(usage: TurnUsage, pricing: ModelPricing | undefined): number {
  if (usage.cacheRead <= 0) return 0;
  if (pricing) {
    return (usage.cacheRead * Math.max(0, pricing.input - pricing.cacheRead)) / 1_000_000;
  }
  return 0;
}

function simulateTurnPair(
  prev: StreamState | undefined,
  turn: ParsedTurn,
  promptTokens: number,
  observedMissedTokens: number,
  noiseFloor: number,
  pricing: ModelPricing,
  sim: TtlSimulation,
): void {
  const readRate = pricing.cacheRead / 1_000_000;
  const write5mRate = pricing.cacheWrite5m / 1_000_000;
  const write1hRate = pricing.cacheWrite1h / 1_000_000;

  if (!prev || prev.normalizedModel !== normalizeModelName(turn.model)) {
    sim.simulated5mCost += promptTokens * write5mRate;
    sim.simulated1hCost += promptTokens * write1hRate;
    return;
  }

  const overlap = Math.min(prev.promptTokens, promptTokens);
  const delta = Math.max(0, promptTokens - prev.promptTokens);
  const idleMs =
    turn.timestampMs > 0 && prev.timestampMs > 0
      ? Math.max(0, turn.timestampMs - prev.timestampMs)
      : 0;

  if (idleMs > LONG_TTL_MS) {
    // Both 5m and 1h caches expired.
    sim.simulated5mCost += promptTokens * write5mRate;
    sim.simulated1hCost += promptTokens * write1hRate;
    return;
  }

  if (idleMs > SHORT_TTL_MS) {
    // 5m cache expired; 1h cache remained warm unless prompt shrunk/mutated completely.
    sim.simulated5mCost += promptTokens * write5mRate;
    sim.simulated1hCost += overlap * readRate + delta * write1hRate;
    if (overlap > noiseFloor) {
      sim.avoidableMisses += 1;
      sim.avoidableMissedTokens += overlap;
    }
    return;
  }

  // Within 5m: both tiers experience the same prefix mutation if one occurred.
  const mutated = observedMissedTokens > noiseFloor ? Math.min(overlap, observedMissedTokens) : 0;
  const kept = Math.max(0, overlap - mutated);
  sim.simulated5mCost += kept * readRate + (mutated + delta) * write5mRate;
  sim.simulated1hCost += kept * readRate + (mutated + delta) * write1hRate;
}

/** Analyze a set of parsed sessions for cache hit rates, waste attribution, and 5m vs 1h TTL ROI. */
export function analyzeSessions(
  sessions: readonly ParsedSession[],
  options: AuditOptions = {},
  scannedFiles = sessions.length,
): AuditReport {
  const noiseFloor = options.noiseFloorTokens ?? DEFAULT_NOISE_FLOOR_TOKENS;
  const defaultTtlMs = options.defaultTtlMs ?? SHORT_TTL_MS;
  const topLimit = options.topLimit ?? 10;

  const causes = emptyCauses();
  const modelMap = new Map<string, ModelSummary>();
  const projectMap = new Map<string, ProjectSummary>();
  const sessionSummaries: SessionSummary[] = [];
  const allMisses: CacheMissEvent[] = [];

  const ttlSimulation: TtlSimulation = {
    observedPromptCost: 0,
    simulated5mCost: 0,
    simulated1hCost: 0,
    savings1hVs5m: 0,
    avoidableMisses: 0,
    avoidableMissedTokens: 0,
    recommendedTtl: "5m",
  };

  let turnsAnalyzed = 0;
  let totalPromptTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalMissCount = 0;
  let totalMissedTokens = 0;
  let totalWastedCost = 0;
  let totalSavedCost = 0;

  for (const session of sessions) {
    const streamStates = new Map<string, StreamState>();
    const sessionCauses = emptyCauses();
    let sessionTurns = 0;
    let sessionPromptTokens = 0;
    let sessionCacheReadTokens = 0;
    let sessionMissCount = 0;
    let sessionMissedTokens = 0;
    let sessionWastedCost = 0;
    let sessionSavedCost = 0;
    let startedAtMs = 0;

    for (const turn of session.turns) {
      if (turn.kind === "reset") {
        streamStates.delete(turn.streamKey);
        continue;
      }

      if (!turn.usage) continue;
      const usage = turn.usage;
      const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      if (promptTokens <= 0) continue;

      if (startedAtMs === 0 && turn.timestampMs > 0) {
        startedAtMs = turn.timestampMs;
      }

      const normalizedModel = normalizeModelName(turn.model);
      const pricing = getModelPricing(turn.model);
      const turnTtlMs = usage.cacheWrite1h > 0 ? LONG_TTL_MS : defaultTtlMs;

      if (turn.kind === "cache_warm") {
        ttlSimulation.observedPromptCost += computeObservedPromptCost(usage, pricing);
        const prev = streamStates.get(turn.streamKey);
        streamStates.set(turn.streamKey, {
          promptTokens,
          cachedTokens: usage.cacheRead + usage.cacheWrite,
          model: turn.model,
          normalizedModel,
          timestampMs: turn.timestampMs,
          ttlMs: turnTtlMs,
          reportedCache: true,
          reportedCacheWrite: (prev?.reportedCacheWrite ?? false) || usage.cacheWrite > 0,
        });
        continue;
      }

      // Assistant turn
      turnsAnalyzed += 1;
      sessionTurns += 1;
      totalPromptTokens += promptTokens;
      totalCacheReadTokens += usage.cacheRead;
      totalCacheWriteTokens += usage.cacheWrite;
      sessionPromptTokens += promptTokens;
      sessionCacheReadTokens += usage.cacheRead;

      const saved = computeTurnSavedCost(usage, pricing);
      totalSavedCost += saved;
      sessionSavedCost += saved;

      const prev = streamStates.get(turn.streamKey);
      const hasCacheSignal = usage.cacheRead + usage.cacheWrite > 0 || (prev?.reportedCache ?? false);
      const expectedCached = prev
        ? prev.reportedCacheWrite
          ? prev.cachedTokens
          : prev.promptTokens
        : 0;
      const invalidatedTokens = prev
        ? Math.max(0, Math.min(expectedCached, promptTokens) - usage.cacheRead)
        : 0;
      const uncachedTailTokens =
        prev && prev.reportedCacheWrite
          ? Math.max(
              0,
              Math.min(prev.promptTokens, promptTokens) -
                Math.max(usage.cacheRead, Math.min(expectedCached, promptTokens)),
            )
          : 0;

      if (pricing && supportsAnthropicTtlTiers(turn.model) && hasCacheSignal) {
        ttlSimulation.observedPromptCost += computeObservedPromptCost(usage, pricing);
        simulateTurnPair(prev, turn, promptTokens, invalidatedTokens, noiseFloor, pricing, ttlSimulation);
      }

      let missCost = 0;
      let missCounted = 0;
      let missTokensCounted = 0;

      if (prev && hasCacheSignal) {
        const idleMs =
          turn.timestampMs > 0 && prev.timestampMs > 0
            ? Math.max(0, turn.timestampMs - prev.timestampMs)
            : 0;
        const modelChanged = normalizedModel !== prev.normalizedModel;

        if (invalidatedTokens > noiseFloor) {
          let cause: CacheMissCause;
          if (modelChanged) {
            cause = "model_switch";
          } else if (turn.timestampMs > 0 && prev.timestampMs > 0 && idleMs > prev.ttlMs) {
            cause = "ttl_expired";
          } else {
            cause = "prefix_mutation";
          }

          const cost = computeMissWastedCost(usage, invalidatedTokens, pricing);
          missCost += cost;
          missCounted += 1;
          missTokensCounted += invalidatedTokens;

          causes[cause].count += 1;
          causes[cause].tokens += invalidatedTokens;
          causes[cause].cost += cost;

          sessionCauses[cause].count += 1;
          sessionCauses[cause].tokens += invalidatedTokens;
          sessionCauses[cause].cost += cost;

          totalMissCount += 1;
          totalMissedTokens += invalidatedTokens;
          totalWastedCost += cost;

          sessionMissCount += 1;
          sessionMissedTokens += invalidatedTokens;
          sessionWastedCost += cost;

          allMisses.push({
            sessionId: session.sessionId,
            source: session.source,
            project: session.project,
            timestampMs: turn.timestampMs,
            model: turn.model,
            previousModel: prev.model,
            cause,
            missedTokens: invalidatedTokens,
            wastedCost: cost,
            idleMs,
            promptTokens,
            cacheReadTokens: usage.cacheRead,
          });
        } else if (uncachedTailTokens > noiseFloor && !modelChanged) {
          const cost = computeMissWastedCost(usage, uncachedTailTokens, pricing);
          missCost += cost;
          missCounted += 1;
          missTokensCounted += uncachedTailTokens;

          causes.uncached_tail.count += 1;
          causes.uncached_tail.tokens += uncachedTailTokens;
          causes.uncached_tail.cost += cost;

          sessionCauses.uncached_tail.count += 1;
          sessionCauses.uncached_tail.tokens += uncachedTailTokens;
          sessionCauses.uncached_tail.cost += cost;

          totalMissCount += 1;
          totalMissedTokens += uncachedTailTokens;
          totalWastedCost += cost;

          sessionMissCount += 1;
          sessionMissedTokens += uncachedTailTokens;
          sessionWastedCost += cost;

          allMisses.push({
            sessionId: session.sessionId,
            source: session.source,
            project: session.project,
            timestampMs: turn.timestampMs,
            model: turn.model,
            previousModel: prev.model,
            cause: "uncached_tail",
            missedTokens: uncachedTailTokens,
            wastedCost: cost,
            idleMs,
            promptTokens,
            cacheReadTokens: usage.cacheRead,
          });
        }
      }

      let modelEntry = modelMap.get(normalizedModel);
      if (!modelEntry) {
        modelEntry = {
          model: normalizedModel,
          turns: 0,
          promptTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          hitRate: 0,
          missCount: 0,
          missedTokens: 0,
          wastedCost: 0,
          savedCost: 0,
        };
        modelMap.set(normalizedModel, modelEntry);
      }
      modelEntry.turns += 1;
      modelEntry.promptTokens += promptTokens;
      modelEntry.cacheReadTokens += usage.cacheRead;
      modelEntry.cacheWriteTokens += usage.cacheWrite;
      modelEntry.missCount += missCounted;
      modelEntry.missedTokens += missTokensCounted;
      modelEntry.wastedCost += missCost;
      modelEntry.savedCost += saved;

      streamStates.set(turn.streamKey, {
        promptTokens,
        cachedTokens: usage.cacheRead + usage.cacheWrite,
        model: turn.model,
        normalizedModel,
        timestampMs: turn.timestampMs,
        ttlMs: turnTtlMs,
        reportedCache: (prev?.reportedCache ?? false) || usage.cacheRead + usage.cacheWrite > 0,
        reportedCacheWrite: (prev?.reportedCacheWrite ?? false) || usage.cacheWrite > 0,
      });
    }

    if (sessionTurns === 0) continue;

    sessionSummaries.push({
      sessionId: session.sessionId,
      source: session.source,
      project: session.project,
      filePath: session.filePath,
      startedAtMs,
      turns: sessionTurns,
      promptTokens: sessionPromptTokens,
      cacheReadTokens: sessionCacheReadTokens,
      hitRate: sessionPromptTokens > 0 ? sessionCacheReadTokens / sessionPromptTokens : 0,
      missCount: sessionMissCount,
      missedTokens: sessionMissedTokens,
      wastedCost: sessionWastedCost,
      savedCost: sessionSavedCost,
      causes: sessionCauses,
    });

    let projectEntry = projectMap.get(session.project);
    if (!projectEntry) {
      projectEntry = {
        project: session.project,
        sessions: 0,
        turns: 0,
        hitRate: 0,
        missCount: 0,
        missedTokens: 0,
        wastedCost: 0,
        savedCost: 0,
      };
      projectMap.set(session.project, projectEntry);
    }
    projectEntry.sessions += 1;
    projectEntry.turns += sessionTurns;
    projectEntry.missCount += sessionMissCount;
    projectEntry.missedTokens += sessionMissedTokens;
    projectEntry.wastedCost += sessionWastedCost;
    projectEntry.savedCost += sessionSavedCost;
  }

  // Finalize hit rates and sorts.
  const projectPromptTotals = new Map<string, { prompt: number; read: number }>();
  for (const s of sessionSummaries) {
    const acc = projectPromptTotals.get(s.project) ?? { prompt: 0, read: 0 };
    acc.prompt += s.promptTokens;
    acc.read += s.cacheReadTokens;
    projectPromptTotals.set(s.project, acc);
  }

  const byModel = Array.from(modelMap.values())
    .map((m) => ({ ...m, hitRate: m.promptTokens > 0 ? m.cacheReadTokens / m.promptTokens : 0 }))
    .sort((a, b) => b.wastedCost - a.wastedCost || b.promptTokens - a.promptTokens);

  const byProject = Array.from(projectMap.values())
    .map((p) => {
      const acc = projectPromptTotals.get(p.project);
      return { ...p, hitRate: acc && acc.prompt > 0 ? acc.read / acc.prompt : 0 };
    })
    .sort((a, b) => b.wastedCost - a.wastedCost || b.turns - a.turns);

  sessionSummaries.sort((a, b) => b.wastedCost - a.wastedCost || b.missedTokens - a.missedTokens);
  allMisses.sort((a, b) => b.wastedCost - a.wastedCost || b.missedTokens - a.missedTokens);

  ttlSimulation.savings1hVs5m = ttlSimulation.simulated5mCost - ttlSimulation.simulated1hCost;
  ttlSimulation.recommendedTtl = ttlSimulation.savings1hVs5m > 0.01 ? "1h" : "5m";

  return {
    scannedFiles,
    sessionsAnalyzed: sessionSummaries.length,
    turnsAnalyzed,
    totalPromptTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    overallHitRate: totalPromptTokens > 0 ? totalCacheReadTokens / totalPromptTokens : 0,
    totalMissCount,
    totalMissedTokens,
    totalWastedCost,
    totalSavedCost,
    causes,
    ttlSimulation,
    byModel,
    byProject,
    topSessions: sessionSummaries.slice(0, topLimit),
    recentMisses: allMisses.slice(0, topLimit),
  };
}
