import type { AuditReport, CacheMissCause } from "./types.ts";

export interface FormatOptions {
  color?: boolean;
  topLimit?: number;
}

const CAUSE_LABELS: Record<CacheMissCause, string> = {
  ttl_expired: "TTL expired (>5m idle)",
  prefix_mutation: "Prefix mutation (within TTL)",
  uncached_tail: "Uncached tail (no breakpoint)",
  model_switch: "Model switch",
};

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 100) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text : " ".repeat(width - text.length) + text;
}

export function formatReport(report: AuditReport, options: FormatOptions = {}): string {
  const useColor = options.color ?? false;
  const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
  const green = (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);
  const red = (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s);
  const yellow = (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s);

  const lines: string[] = [];

  lines.push(bold("cachescope — Prompt Cache Audit"));
  lines.push(
    dim(
      `Sessions: ${report.sessionsAnalyzed} (scanned ${report.scannedFiles} files) | Turns: ${report.turnsAnalyzed}`,
    ),
  );
  lines.push("");

  if (report.turnsAnalyzed === 0) {
    lines.push("No assistant turns with token usage were found.");
    return lines.join("\n");
  }

  lines.push(
    `Cache hit rate: ${bold(formatPercent(report.overallHitRate))}  ` +
      `(${formatTokens(report.totalCacheReadTokens)} read / ${formatTokens(report.totalPromptTokens)} prompt)`,
  );
  lines.push(
    `Saved by cache: ${green(formatUsd(report.totalSavedCost))}  |  ` +
      `Cache waste: ${report.totalWastedCost > 0 ? red(formatUsd(report.totalWastedCost)) : formatUsd(0)} ` +
      `(${report.totalMissCount} misses, ${formatTokens(report.totalMissedTokens)} tokens re-billed)`,
  );

  // Cause breakdown
  lines.push("");
  lines.push(bold("Waste by Cause"));
  const causeOrder: CacheMissCause[] = ["ttl_expired", "prefix_mutation", "uncached_tail", "model_switch"];
  for (const cause of causeOrder) {
    const entry = report.causes[cause];
    const share = report.totalMissedTokens > 0 ? entry.tokens / report.totalMissedTokens : 0;
    lines.push(
      `  ${padRight(CAUSE_LABELS[cause], 30)} ` +
        `${padLeft(String(entry.count), 5)} misses  ` +
        `${padLeft(formatTokens(entry.tokens), 8)} tok  ` +
        `${padLeft(formatPercent(share), 6)}  ` +
        `${padLeft(formatUsd(entry.cost), 9)}`,
    );
  }

  // 5m vs 1h TTL simulation
  const sim = report.ttlSimulation;
  if (sim.simulated5mCost > 0 || sim.simulated1hCost > 0) {
    lines.push("");
    lines.push(bold("5m vs 1h TTL Simulation (Claude models)"));
    lines.push(
      `  Simulated 5m TTL prompt spend : ${formatUsd(sim.simulated5mCost)}`,
    );
    lines.push(
      `  Simulated 1h TTL prompt spend : ${formatUsd(sim.simulated1hCost)}`,
    );
    lines.push(
      `  Misses in 5m..1h idle window  : ${sim.avoidableMisses} (${formatTokens(sim.avoidableMissedTokens)} tokens)`,
    );
    const verdict =
      sim.savings1hVs5m > 0.01
        ? green(`Switch to 1h TTL saves ~${formatUsd(sim.savings1hVs5m)} on this workload`)
        : sim.savings1hVs5m < -0.01
          ? yellow(`Keep 5m TTL (1h write premium would cost ~${formatUsd(-sim.savings1hVs5m)} extra)`)
          : "Break-even between 5m and 1h TTL";
    lines.push(`  Recommendation                : ${verdict}`);
  }

  // Model breakdown
  if (report.byModel.length > 0) {
    lines.push("");
    lines.push(bold("By Model"));
    lines.push(
      dim(
        `  ${padRight("Model", 30)} ${padLeft("Turns", 6)} ${padLeft("Hit%", 7)} ${padLeft("Misses", 7)} ${padLeft("Wasted", 9)} ${padLeft("Saved", 9)}`,
      ),
    );
    for (const m of report.byModel.slice(0, 8)) {
      lines.push(
        `  ${padRight(m.model, 30)} ${padLeft(String(m.turns), 6)} ${padLeft(formatPercent(m.hitRate), 7)} ` +
          `${padLeft(String(m.missCount), 7)} ${padLeft(formatUsd(m.wastedCost), 9)} ${padLeft(formatUsd(m.savedCost), 9)}`,
      );
    }
  }

  // Top projects
  if (report.byProject.length > 0) {
    lines.push("");
    lines.push(bold("Top Projects by Waste"));
    lines.push(
      dim(
        `  ${padRight("Project", 28)} ${padLeft("Sess", 5)} ${padLeft("Hit%", 7)} ${padLeft("Misses", 7)} ${padLeft("Wasted", 9)} ${padLeft("Saved", 9)}`,
      ),
    );
    for (const p of report.byProject.slice(0, options.topLimit ?? 8)) {
      lines.push(
        `  ${padRight(p.project, 28)} ${padLeft(String(p.sessions), 5)} ${padLeft(formatPercent(p.hitRate), 7)} ` +
          `${padLeft(String(p.missCount), 7)} ${padLeft(formatUsd(p.wastedCost), 9)} ${padLeft(formatUsd(p.savedCost), 9)}`,
      );
    }
  }

  // Worst misses
  const topMisses = report.recentMisses.slice(0, options.topLimit ?? 5);
  if (topMisses.length > 0) {
    lines.push("");
    lines.push(bold("Largest Cache Misses"));
    for (const miss of topMisses) {
      const idleText = miss.idleMs > 0 ? `idle ${formatDuration(miss.idleMs)}` : "immediate";
      lines.push(
        `  ${padRight(miss.project, 20)} ${padRight(miss.cause, 16)} ` +
          `${padLeft(formatTokens(miss.missedTokens), 8)} tok  ` +
          `${padLeft(formatUsd(miss.wastedCost), 8)}  ${dim(`${idleText} (${miss.model})`)}`,
      );
    }
  }

  return lines.join("\n");
}
