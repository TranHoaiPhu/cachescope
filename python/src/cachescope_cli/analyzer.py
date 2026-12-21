from __future__ import annotations

from dataclasses import dataclass

from .pricing import get_model_pricing, normalize_model_name, supports_anthropic_ttl_tiers
from .types import (
    AuditReport,
    CacheMissCause,
    CacheMissEvent,
    CauseStats,
    ModelPricing,
    ModelSummary,
    ParsedSession,
    ParsedTurn,
    ProjectSummary,
    SessionSummary,
    TtlSimulation,
    TurnUsage,
)

DEFAULT_NOISE_FLOOR_TOKENS = 1024
SHORT_TTL_MS = 5 * 60 * 1000
LONG_TTL_MS = 60 * 60 * 1000


@dataclass
class _StreamState:
    prompt_tokens: float
    cached_tokens: float
    model: str
    normalized_model: str
    timestamp_ms: float
    ttl_ms: float
    reported_cache: bool
    reported_cache_write: bool


def _empty_causes() -> dict[str, CauseStats]:
    return {
        "ttl_expired": CauseStats(),
        "prefix_mutation": CauseStats(),
        "uncached_tail": CauseStats(),
        "model_switch": CauseStats(),
    }


def _compute_observed_prompt_cost(usage: TurnUsage, pricing: ModelPricing | None) -> float:
    if usage.reported_cost is not None:
        return usage.reported_cost.input + usage.reported_cost.cache_read + usage.reported_cost.cache_write
    if pricing is None:
        return 0.0
    write_1h = min(usage.cache_write, usage.cache_write_1h)
    write_5m = max(0.0, usage.cache_write - write_1h)
    return (
        usage.input * pricing.input
        + usage.cache_read * pricing.cache_read
        + write_5m * pricing.cache_write_5m
        + write_1h * pricing.cache_write_1h
    ) / 1_000_000.0


def _compute_miss_wasted_cost(
    usage: TurnUsage,
    missed_tokens: float,
    pricing: ModelPricing | None,
) -> float:
    paid_tokens = usage.input + usage.cache_write
    if usage.reported_cost is not None:
        paid_per_token = (
            (usage.reported_cost.input + usage.reported_cost.cache_write) / paid_tokens
            if paid_tokens > 0
            else 0.0
        )
        read_per_token = (
            usage.reported_cost.cache_read / usage.cache_read
            if usage.cache_read > 0
            else ((pricing.cache_read if pricing else 0.0) / 1_000_000.0)
        )
        return missed_tokens * max(0.0, paid_per_token - read_per_token)
    if pricing is None:
        return 0.0
    write_1h = min(usage.cache_write, usage.cache_write_1h)
    write_5m = max(0.0, usage.cache_write - write_1h)
    paid_cost = (
        usage.input * pricing.input
        + write_5m * pricing.cache_write_5m
        + write_1h * pricing.cache_write_1h
    ) / 1_000_000.0
    paid_per_token = paid_cost / paid_tokens if paid_tokens > 0 else pricing.input / 1_000_000.0
    read_per_token = pricing.cache_read / 1_000_000.0
    return missed_tokens * max(0.0, paid_per_token - read_per_token)


def _compute_turn_saved_cost(usage: TurnUsage, pricing: ModelPricing | None) -> float:
    if usage.cache_read <= 0 or pricing is None:
        return 0.0
    return (usage.cache_read * max(0.0, pricing.input - pricing.cache_read)) / 1_000_000.0


def _simulate_turn_pair(
    prev: _StreamState | None,
    turn: ParsedTurn,
    prompt_tokens: float,
    observed_missed_tokens: float,
    noise_floor: float,
    pricing: ModelPricing,
    sim: TtlSimulation,
) -> None:
    read_rate = pricing.cache_read / 1_000_000.0
    write_5m_rate = pricing.cache_write_5m / 1_000_000.0
    write_1h_rate = pricing.cache_write_1h / 1_000_000.0

    if prev is None or prev.normalized_model != normalize_model_name(turn.model):
        sim.simulated_5m_cost += prompt_tokens * write_5m_rate
        sim.simulated_1h_cost += prompt_tokens * write_1h_rate
        return

    overlap = min(prev.prompt_tokens, prompt_tokens)
    delta = max(0.0, prompt_tokens - prev.prompt_tokens)
    idle_ms = (
        max(0.0, turn.timestamp_ms - prev.timestamp_ms)
        if turn.timestamp_ms > 0 and prev.timestamp_ms > 0
        else 0.0
    )

    if idle_ms > LONG_TTL_MS:
        sim.simulated_5m_cost += prompt_tokens * write_5m_rate
        sim.simulated_1h_cost += prompt_tokens * write_1h_rate
        return

    if idle_ms > SHORT_TTL_MS:
        sim.simulated_5m_cost += prompt_tokens * write_5m_rate
        sim.simulated_1h_cost += overlap * read_rate + delta * write_1h_rate
        if overlap > noise_floor:
            sim.avoidable_misses += 1
            sim.avoidable_missed_tokens += overlap
        return

    mutated = min(overlap, observed_missed_tokens) if observed_missed_tokens > noise_floor else 0.0
    kept = max(0.0, overlap - mutated)
    sim.simulated_5m_cost += kept * read_rate + (mutated + delta) * write_5m_rate
    sim.simulated_1h_cost += kept * read_rate + (mutated + delta) * write_1h_rate


def analyze_sessions(
    sessions: list[ParsedSession],
    *,
    noise_floor_tokens: int = DEFAULT_NOISE_FLOOR_TOKENS,
    default_ttl_ms: float = SHORT_TTL_MS,
    top_limit: int = 10,
    scanned_files: int | None = None,
) -> AuditReport:
    noise_floor = float(noise_floor_tokens)
    causes = _empty_causes()
    model_map: dict[str, ModelSummary] = {}
    project_map: dict[str, ProjectSummary] = {}
    session_summaries: list[SessionSummary] = []
    all_misses: list[CacheMissEvent] = []
    ttl_sim = TtlSimulation()

    turns_analyzed = 0
    total_prompt_tokens = 0.0
    total_cache_read_tokens = 0.0
    total_cache_write_tokens = 0.0
    total_miss_count = 0
    total_missed_tokens = 0.0
    total_wasted_cost = 0.0
    total_saved_cost = 0.0

    for session in sessions:
        stream_states: dict[str, _StreamState] = {}
        session_causes = _empty_causes()
        session_turns = 0
        session_prompt_tokens = 0.0
        session_cache_read_tokens = 0.0
        session_miss_count = 0
        session_missed_tokens = 0.0
        session_wasted_cost = 0.0
        session_saved_cost = 0.0
        started_at_ms = 0.0

        for turn in session.turns:
            if turn.kind == "reset":
                stream_states.pop(turn.stream_key, None)
                continue

            if turn.usage is None:
                continue
            usage = turn.usage
            prompt_tokens = usage.input + usage.cache_read + usage.cache_write
            if prompt_tokens <= 0:
                continue

            if started_at_ms == 0.0 and turn.timestamp_ms > 0:
                started_at_ms = turn.timestamp_ms

            normalized_model = normalize_model_name(turn.model)
            pricing = get_model_pricing(turn.model)
            turn_ttl_ms = float(LONG_TTL_MS if usage.cache_write_1h > 0 else default_ttl_ms)

            if turn.kind == "cache_warm":
                ttl_sim.observed_prompt_cost += _compute_observed_prompt_cost(usage, pricing)
                prev = stream_states.get(turn.stream_key)
                stream_states[turn.stream_key] = _StreamState(
                    prompt_tokens=prompt_tokens,
                    cached_tokens=usage.cache_read + usage.cache_write,
                    model=turn.model,
                    normalized_model=normalized_model,
                    timestamp_ms=turn.timestamp_ms,
                    ttl_ms=turn_ttl_ms,
                    reported_cache=True,
                    reported_cache_write=(prev.reported_cache_write if prev else False) or usage.cache_write > 0,
                )
                continue

            turns_analyzed += 1
            session_turns += 1
            total_prompt_tokens += prompt_tokens
            total_cache_read_tokens += usage.cache_read
            total_cache_write_tokens += usage.cache_write
            session_prompt_tokens += prompt_tokens
            session_cache_read_tokens += usage.cache_read

            saved = _compute_turn_saved_cost(usage, pricing)
            total_saved_cost += saved
            session_saved_cost += saved

            prev = stream_states.get(turn.stream_key)
            has_cache_signal = (usage.cache_read + usage.cache_write > 0) or (prev.reported_cache if prev else False)
            expected_cached = (
                (prev.cached_tokens if prev.reported_cache_write else prev.prompt_tokens)
                if prev is not None
                else 0.0
            )
            invalidated_tokens = (
                max(0.0, min(expected_cached, prompt_tokens) - usage.cache_read) if prev is not None else 0.0
            )
            uncached_tail_tokens = (
                max(
                    0.0,
                    min(prev.prompt_tokens, prompt_tokens)
                    - max(usage.cache_read, min(expected_cached, prompt_tokens)),
                )
                if prev is not None and prev.reported_cache_write
                else 0.0
            )

            if pricing is not None and supports_anthropic_ttl_tiers(turn.model) and has_cache_signal:
                ttl_sim.observed_prompt_cost += _compute_observed_prompt_cost(usage, pricing)
                _simulate_turn_pair(prev, turn, prompt_tokens, invalidated_tokens, noise_floor, pricing, ttl_sim)

            miss_cost = 0.0
            miss_counted = 0
            miss_tokens_counted = 0.0

            if prev is not None and has_cache_signal:
                idle_ms = (
                    max(0.0, turn.timestamp_ms - prev.timestamp_ms)
                    if turn.timestamp_ms > 0 and prev.timestamp_ms > 0
                    else 0.0
                )
                model_changed = normalized_model != prev.normalized_model

                if invalidated_tokens > noise_floor:
                    cause: CacheMissCause
                    if model_changed:
                        cause = "model_switch"
                    elif turn.timestamp_ms > 0 and prev.timestamp_ms > 0 and idle_ms > prev.ttl_ms:
                        cause = "ttl_expired"
                    else:
                        cause = "prefix_mutation"

                    cost = _compute_miss_wasted_cost(usage, invalidated_tokens, pricing)
                    miss_cost += cost
                    miss_counted += 1
                    miss_tokens_counted += invalidated_tokens

                    causes[cause].count += 1
                    causes[cause].tokens += invalidated_tokens
                    causes[cause].cost += cost
                    session_causes[cause].count += 1
                    session_causes[cause].tokens += invalidated_tokens
                    session_causes[cause].cost += cost

                    total_miss_count += 1
                    total_missed_tokens += invalidated_tokens
                    total_wasted_cost += cost
                    session_miss_count += 1
                    session_missed_tokens += invalidated_tokens
                    session_wasted_cost += cost

                    all_misses.append(
                        CacheMissEvent(
                            session_id=session.session_id,
                            source=session.source,
                            project=session.project,
                            timestamp_ms=turn.timestamp_ms,
                            model=turn.model,
                            previous_model=prev.model,
                            cause=cause,
                            missed_tokens=invalidated_tokens,
                            wasted_cost=cost,
                            idle_ms=idle_ms,
                            prompt_tokens=prompt_tokens,
                            cache_read_tokens=usage.cache_read,
                        )
                    )
                elif uncached_tail_tokens > noise_floor and not model_changed:
                    cost = _compute_miss_wasted_cost(usage, uncached_tail_tokens, pricing)
                    miss_cost += cost
                    miss_counted += 1
                    miss_tokens_counted += uncached_tail_tokens

                    causes["uncached_tail"].count += 1
                    causes["uncached_tail"].tokens += uncached_tail_tokens
                    causes["uncached_tail"].cost += cost
                    session_causes["uncached_tail"].count += 1
                    session_causes["uncached_tail"].tokens += uncached_tail_tokens
                    session_causes["uncached_tail"].cost += cost

                    total_miss_count += 1
                    total_missed_tokens += uncached_tail_tokens
                    total_wasted_cost += cost
                    session_miss_count += 1
                    session_missed_tokens += uncached_tail_tokens
                    session_wasted_cost += cost

                    all_misses.append(
                        CacheMissEvent(
                            session_id=session.session_id,
                            source=session.source,
                            project=session.project,
                            timestamp_ms=turn.timestamp_ms,
                            model=turn.model,
                            previous_model=prev.model,
                            cause="uncached_tail",
                            missed_tokens=uncached_tail_tokens,
                            wasted_cost=cost,
                            idle_ms=idle_ms,
                            prompt_tokens=prompt_tokens,
                            cache_read_tokens=usage.cache_read,
                        )
                    )

            model_entry = model_map.get(normalized_model)
            if model_entry is None:
                model_entry = ModelSummary(model=normalized_model)
                model_map[normalized_model] = model_entry
            model_entry.turns += 1
            model_entry.prompt_tokens += prompt_tokens
            model_entry.cache_read_tokens += usage.cache_read
            model_entry.cache_write_tokens += usage.cache_write
            model_entry.miss_count += miss_counted
            model_entry.missed_tokens += miss_tokens_counted
            model_entry.wasted_cost += miss_cost
            model_entry.saved_cost += saved

            stream_states[turn.stream_key] = _StreamState(
                prompt_tokens=prompt_tokens,
                cached_tokens=usage.cache_read + usage.cache_write,
                model=turn.model,
                normalized_model=normalized_model,
                timestamp_ms=turn.timestamp_ms,
                ttl_ms=turn_ttl_ms,
                reported_cache=(prev.reported_cache if prev else False) or (usage.cache_read + usage.cache_write > 0),
                reported_cache_write=(prev.reported_cache_write if prev else False) or usage.cache_write > 0,
            )

        if session_turns == 0:
            continue

        session_summaries.append(
            SessionSummary(
                session_id=session.session_id,
                source=session.source,
                project=session.project,
                file_path=session.file_path,
                started_at_ms=started_at_ms,
                turns=session_turns,
                prompt_tokens=session_prompt_tokens,
                cache_read_tokens=session_cache_read_tokens,
                hit_rate=session_cache_read_tokens / session_prompt_tokens if session_prompt_tokens > 0 else 0.0,
                miss_count=session_miss_count,
                missed_tokens=session_missed_tokens,
                wasted_cost=session_wasted_cost,
                saved_cost=session_saved_cost,
                causes=session_causes,
            )
        )

        project_entry = project_map.get(session.project)
        if project_entry is None:
            project_entry = ProjectSummary(project=session.project)
            project_map[session.project] = project_entry
        project_entry.sessions += 1
        project_entry.turns += session_turns
        project_entry.miss_count += session_miss_count
        project_entry.missed_tokens += session_missed_tokens
        project_entry.wasted_cost += session_wasted_cost
        project_entry.saved_cost += session_saved_cost

    project_prompt_totals: dict[str, tuple[float, float]] = {}
    for s in session_summaries:
        prev_prompt, prev_read = project_prompt_totals.get(s.project, (0.0, 0.0))
        project_prompt_totals[s.project] = (prev_prompt + s.prompt_tokens, prev_read + s.cache_read_tokens)

    by_model = []
    for m in model_map.values():
        m.hit_rate = m.cache_read_tokens / m.prompt_tokens if m.prompt_tokens > 0 else 0.0
        by_model.append(m)
    by_model.sort(key=lambda m: (-m.wasted_cost, -m.prompt_tokens))

    by_project = []
    for p in project_map.values():
        prompt_t, read_t = project_prompt_totals.get(p.project, (0.0, 0.0))
        p.hit_rate = read_t / prompt_t if prompt_t > 0 else 0.0
        by_project.append(p)
    by_project.sort(key=lambda p: (-p.wasted_cost, -p.turns))

    session_summaries.sort(key=lambda s: (-s.wasted_cost, -s.missed_tokens))
    all_misses.sort(key=lambda m: (-m.wasted_cost, -m.missed_tokens))

    ttl_sim.savings_1h_vs_5m = ttl_sim.simulated_5m_cost - ttl_sim.simulated_1h_cost
    ttl_sim.recommended_ttl = "1h" if ttl_sim.savings_1h_vs_5m > 0.01 else "5m"

    return AuditReport(
        scanned_files=len(sessions) if scanned_files is None else scanned_files,
        sessions_analyzed=len(session_summaries),
        turns_analyzed=turns_analyzed,
        total_prompt_tokens=total_prompt_tokens,
        total_cache_read_tokens=total_cache_read_tokens,
        total_cache_write_tokens=total_cache_write_tokens,
        overall_hit_rate=total_cache_read_tokens / total_prompt_tokens if total_prompt_tokens > 0 else 0.0,
        total_miss_count=total_miss_count,
        total_missed_tokens=total_missed_tokens,
        total_wasted_cost=total_wasted_cost,
        total_saved_cost=total_saved_cost,
        causes=causes,
        ttl_simulation=ttl_sim,
        by_model=by_model,
        by_project=by_project,
        top_sessions=session_summaries[:top_limit],
        recent_misses=all_misses[:top_limit],
    )
