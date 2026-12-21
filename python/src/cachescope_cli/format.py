from __future__ import annotations

from .types import AuditReport

_CAUSE_LABELS = {
    "ttl_expired": "TTL expired (>5m idle)",
    "prefix_mutation": "Prefix mutation (within TTL)",
    "uncached_tail": "Uncached tail (no breakpoint)",
    "model_switch": "Model switch",
}


def format_tokens(n: float) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.2f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}k"
    return str(round(n))


def format_usd(n: float) -> str:
    ab = abs(n)
    sign = "-" if n < 0 else ""
    if ab >= 1:
        return f"{sign}${ab:.2f}"
    if ab >= 0.01:
        return f"{sign}${ab:.3f}"
    return f"{sign}${ab:.4f}"


def format_percent(ratio: float) -> str:
    return f"{ratio * 100:.1f}%"


def format_duration(ms: float) -> str:
    if ms < 1000:
        return f"{round(ms)}ms"
    total_seconds = round(ms / 1000)
    hours = total_seconds // 3600
    minutes = (total_seconds % 3600) // 60
    seconds = total_seconds % 60
    if hours > 0:
        return f"{hours}h {minutes}m"
    if minutes > 0:
        return f"{minutes}m {seconds}s"
    return f"{seconds}s"


def _pad_right(text: str, width: int) -> str:
    return text[:width] if len(text) >= width else text + " " * (width - len(text))


def _pad_left(text: str, width: int) -> str:
    return text if len(text) >= width else " " * (width - len(text)) + text


def format_report(report: AuditReport, *, color: bool = False, top_limit: int | None = None) -> str:
    def bold(s: str) -> str:
        return f"\x1b[1m{s}\x1b[0m" if color else s

    def dim(s: str) -> str:
        return f"\x1b[2m{s}\x1b[0m" if color else s

    def green(s: str) -> str:
        return f"\x1b[32m{s}\x1b[0m" if color else s

    def red(s: str) -> str:
        return f"\x1b[31m{s}\x1b[0m" if color else s

    def yellow(s: str) -> str:
        return f"\x1b[33m{s}\x1b[0m" if color else s

    lines: list[str] = [
        bold("cachescope — Prompt Cache Audit"),
        dim(f"Sessions: {report.sessions_analyzed} (scanned {report.scanned_files} files) | Turns: {report.turns_analyzed}"),
        "",
    ]

    if report.turns_analyzed == 0:
        lines.append("No assistant turns with token usage were found.")
        return "\n".join(lines)

    lines.append(
        f"Cache hit rate: {bold(format_percent(report.overall_hit_rate))}  "
        f"({format_tokens(report.total_cache_read_tokens)} read / {format_tokens(report.total_prompt_tokens)} prompt)"
    )
    waste_str = red(format_usd(report.total_wasted_cost)) if report.total_wasted_cost > 0 else format_usd(0)
    lines.append(
        f"Saved by cache: {green(format_usd(report.total_saved_cost))}  |  "
        f"Cache waste: {waste_str} "
        f"({report.total_miss_count} misses, {format_tokens(report.total_missed_tokens)} tokens re-billed)"
    )

    lines.extend(["", bold("Waste by Cause")])
    for cause in ("ttl_expired", "prefix_mutation", "uncached_tail", "model_switch"):
        entry = report.causes[cause]
        share = entry.tokens / report.total_missed_tokens if report.total_missed_tokens > 0 else 0.0
        lines.append(
            f"  {_pad_right(_CAUSE_LABELS[cause], 30)} "
            f"{_pad_left(str(entry.count), 5)} misses  "
            f"{_pad_left(format_tokens(entry.tokens), 8)} tok  "
            f"{_pad_left(format_percent(share), 6)}  "
            f"{_pad_left(format_usd(entry.cost), 9)}"
        )

    sim = report.ttl_simulation
    if sim.simulated_5m_cost > 0 or sim.simulated_1h_cost > 0:
        lines.extend(
            [
                "",
                bold("5m vs 1h TTL Simulation (Claude models)"),
                f"  Simulated 5m TTL prompt spend : {format_usd(sim.simulated_5m_cost)}",
                f"  Simulated 1h TTL prompt spend : {format_usd(sim.simulated_1h_cost)}",
                f"  Misses in 5m..1h idle window  : {sim.avoidable_misses} ({format_tokens(sim.avoidable_missed_tokens)} tokens)",
            ]
        )
        if sim.savings_1h_vs_5m > 0.01:
            verdict = green(f"Switch to 1h TTL saves ~{format_usd(sim.savings_1h_vs_5m)} on this workload")
        elif sim.savings_1h_vs_5m < -0.01:
            verdict = yellow(f"Keep 5m TTL (1h write premium would cost ~{format_usd(-sim.savings_1h_vs_5m)} extra)")
        else:
            verdict = "Break-even between 5m and 1h TTL"
        lines.append(f"  Recommendation                : {verdict}")

    if report.by_model:
        lines.extend(
            [
                "",
                bold("By Model"),
                dim(
                    f"  {_pad_right('Model', 30)} {_pad_left('Turns', 6)} {_pad_left('Hit%', 7)} "
                    f"{_pad_left('Misses', 7)} {_pad_left('Wasted', 9)} {_pad_left('Saved', 9)}"
                ),
            ]
        )
        for m in report.by_model[:8]:
            lines.append(
                f"  {_pad_right(m.model, 30)} {_pad_left(str(m.turns), 6)} {_pad_left(format_percent(m.hit_rate), 7)} "
                f"{_pad_left(str(m.miss_count), 7)} {_pad_left(format_usd(m.wasted_cost), 9)} {_pad_left(format_usd(m.saved_cost), 9)}"
            )

    if report.by_project:
        proj_limit = top_limit if top_limit is not None else 8
        lines.extend(
            [
                "",
                bold("Top Projects by Waste"),
                dim(
                    f"  {_pad_right('Project', 28)} {_pad_left('Sess', 5)} {_pad_left('Hit%', 7)} "
                    f"{_pad_left('Misses', 7)} {_pad_left('Wasted', 9)} {_pad_left('Saved', 9)}"
                ),
            ]
        )
        for p in report.by_project[:proj_limit]:
            lines.append(
                f"  {_pad_right(p.project, 28)} {_pad_left(str(p.sessions), 5)} {_pad_left(format_percent(p.hit_rate), 7)} "
                f"{_pad_left(str(p.miss_count), 7)} {_pad_left(format_usd(p.wasted_cost), 9)} {_pad_left(format_usd(p.saved_cost), 9)}"
            )

    miss_limit = top_limit if top_limit is not None else 5
    top_misses = report.recent_misses[:miss_limit]
    if top_misses:
        lines.extend(["", bold("Largest Cache Misses")])
        for miss in top_misses:
            idle_text = f"idle {format_duration(miss.idle_ms)}" if miss.idle_ms > 0 else "immediate"
            lines.append(
                f"  {_pad_right(miss.project, 20)} {_pad_right(miss.cause, 16)} "
                f"{_pad_left(format_tokens(miss.missed_tokens), 8)} tok  "
                f"{_pad_left(format_usd(miss.wasted_cost), 8)}  {dim(f'{idle_text} ({miss.model})')}"
            )

    return "\n".join(lines)
