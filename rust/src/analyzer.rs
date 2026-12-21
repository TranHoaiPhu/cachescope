use std::collections::HashMap;

use crate::pricing::{get_model_pricing, normalize_model_name, supports_anthropic_ttl_tiers};
use crate::types::{
    empty_causes, AuditOptions, AuditReport, CacheMissCause, CacheMissEvent, ModelPricing,
    ModelSummary, ParsedSession, ParsedTurn, ProjectSummary, SessionSummary, TtlSimulation,
    TtlTier, TurnKind, TurnUsage,
};

pub const DEFAULT_NOISE_FLOOR_TOKENS: f64 = 1024.0;
pub const SHORT_TTL_MS: f64 = (5 * 60 * 1000) as f64;
pub const LONG_TTL_MS: f64 = (60 * 60 * 1000) as f64;

#[derive(Clone)]
struct StreamState {
    prompt_tokens: f64,
    cached_tokens: f64,
    model: String,
    normalized_model: String,
    timestamp_ms: f64,
    ttl_ms: f64,
    reported_cache: bool,
    reported_cache_write: bool,
}

fn compute_observed_prompt_cost(usage: &TurnUsage, pricing: Option<ModelPricing>) -> f64 {
    if let Some(rc) = usage.reported_cost {
        return rc.input + rc.cache_read + rc.cache_write;
    }
    let Some(p) = pricing else {
        return 0.0;
    };
    let write_1h = usage.cache_write.min(usage.cache_write_1h);
    let write_5m = (usage.cache_write - write_1h).max(0.0);
    (usage.input * p.input
        + usage.cache_read * p.cache_read
        + write_5m * p.cache_write_5m
        + write_1h * p.cache_write_1h)
        / 1_000_000.0
}

fn compute_miss_wasted_cost(
    usage: &TurnUsage,
    missed_tokens: f64,
    pricing: Option<ModelPricing>,
) -> f64 {
    let paid_tokens = usage.input + usage.cache_write;
    if let Some(rc) = usage.reported_cost {
        let paid_per_token = if paid_tokens > 0.0 {
            (rc.input + rc.cache_write) / paid_tokens
        } else {
            0.0
        };
        let read_per_token = if usage.cache_read > 0.0 {
            rc.cache_read / usage.cache_read
        } else {
            pricing.map(|p| p.cache_read).unwrap_or(0.0) / 1_000_000.0
        };
        return missed_tokens * (paid_per_token - read_per_token).max(0.0);
    }
    let Some(p) = pricing else {
        return 0.0;
    };
    let write_1h = usage.cache_write.min(usage.cache_write_1h);
    let write_5m = (usage.cache_write - write_1h).max(0.0);
    let paid_cost = (usage.input * p.input
        + write_5m * p.cache_write_5m
        + write_1h * p.cache_write_1h)
        / 1_000_000.0;
    let paid_per_token = if paid_tokens > 0.0 {
        paid_cost / paid_tokens
    } else {
        p.input / 1_000_000.0
    };
    let read_per_token = p.cache_read / 1_000_000.0;
    missed_tokens * (paid_per_token - read_per_token).max(0.0)
}

fn compute_turn_saved_cost(usage: &TurnUsage, pricing: Option<ModelPricing>) -> f64 {
    if usage.cache_read <= 0.0 {
        return 0.0;
    }
    match pricing {
        Some(p) => (usage.cache_read * (p.input - p.cache_read).max(0.0)) / 1_000_000.0,
        None => 0.0,
    }
}

fn simulate_turn_pair(
    prev: Option<&StreamState>,
    turn: &ParsedTurn,
    prompt_tokens: f64,
    observed_missed_tokens: f64,
    noise_floor: f64,
    pricing: ModelPricing,
    sim: &mut TtlSimulation,
) {
    let read_rate = pricing.cache_read / 1_000_000.0;
    let write_5m_rate = pricing.cache_write_5m / 1_000_000.0;
    let write_1h_rate = pricing.cache_write_1h / 1_000_000.0;

    let Some(prev) = prev else {
        sim.simulated5m_cost += prompt_tokens * write_5m_rate;
        sim.simulated1h_cost += prompt_tokens * write_1h_rate;
        return;
    };
    if prev.normalized_model != normalize_model_name(&turn.model) {
        sim.simulated5m_cost += prompt_tokens * write_5m_rate;
        sim.simulated1h_cost += prompt_tokens * write_1h_rate;
        return;
    }

    let overlap = prev.prompt_tokens.min(prompt_tokens);
    let delta = (prompt_tokens - prev.prompt_tokens).max(0.0);
    let idle_ms = if turn.timestamp_ms > 0.0 && prev.timestamp_ms > 0.0 {
        (turn.timestamp_ms - prev.timestamp_ms).max(0.0)
    } else {
        0.0
    };

    if idle_ms > LONG_TTL_MS {
        sim.simulated5m_cost += prompt_tokens * write_5m_rate;
        sim.simulated1h_cost += prompt_tokens * write_1h_rate;
        return;
    }

    if idle_ms > SHORT_TTL_MS {
        sim.simulated5m_cost += prompt_tokens * write_5m_rate;
        sim.simulated1h_cost += overlap * read_rate + delta * write_1h_rate;
        if overlap > noise_floor {
            sim.avoidable_misses += 1;
            sim.avoidable_missed_tokens += overlap;
        }
        return;
    }

    let mutated = if observed_missed_tokens > noise_floor {
        overlap.min(observed_missed_tokens)
    } else {
        0.0
    };
    let kept = (overlap - mutated).max(0.0);
    sim.simulated5m_cost += kept * read_rate + (mutated + delta) * write_5m_rate;
    sim.simulated1h_cost += kept * read_rate + (mutated + delta) * write_1h_rate;
}

/// Analyze parsed sessions for cache hit rates, waste attribution, and 5m vs 1h TTL ROI.
pub fn analyze_sessions(
    sessions: &[ParsedSession],
    options: AuditOptions,
    scanned_files: usize,
) -> AuditReport {
    let noise_floor = options.noise_floor_tokens;
    let default_ttl_ms = options.default_ttl_ms;
    let top_limit = options.top_limit;

    let mut causes = empty_causes();
    let mut models: Vec<ModelSummary> = Vec::new();
    let mut model_indices: HashMap<String, usize> = HashMap::new();
    let mut projects: Vec<ProjectSummary> = Vec::new();
    let mut project_indices: HashMap<String, usize> = HashMap::new();
    let mut session_summaries: Vec<SessionSummary> = Vec::new();
    let mut all_misses: Vec<CacheMissEvent> = Vec::new();
    let mut ttl_simulation = TtlSimulation::default();

    let mut turns_analyzed: usize = 0;
    let mut total_prompt_tokens = 0.0_f64;
    let mut total_cache_read_tokens = 0.0_f64;
    let mut total_cache_write_tokens = 0.0_f64;
    let mut total_miss_count: usize = 0;
    let mut total_missed_tokens = 0.0_f64;
    let mut total_wasted_cost = 0.0_f64;
    let mut total_saved_cost = 0.0_f64;

    for session in sessions {
        let mut stream_states: HashMap<String, StreamState> = HashMap::new();
        let mut session_causes = empty_causes();
        let mut session_turns: usize = 0;
        let mut session_prompt_tokens = 0.0_f64;
        let mut session_cache_read_tokens = 0.0_f64;
        let mut session_miss_count: usize = 0;
        let mut session_missed_tokens = 0.0_f64;
        let mut session_wasted_cost = 0.0_f64;
        let mut session_saved_cost = 0.0_f64;
        let mut started_at_ms = 0.0_f64;

        for turn in &session.turns {
            if turn.kind == TurnKind::Reset {
                stream_states.remove(&turn.stream_key);
                continue;
            }
            let Some(usage) = turn.usage else {
                continue;
            };
            let prompt_tokens = usage.input + usage.cache_read + usage.cache_write;
            if prompt_tokens <= 0.0 {
                continue;
            }

            if started_at_ms == 0.0 && turn.timestamp_ms > 0.0 {
                started_at_ms = turn.timestamp_ms;
            }

            let normalized_model = normalize_model_name(&turn.model);
            let pricing = get_model_pricing(&turn.model);
            let turn_ttl_ms = if usage.cache_write_1h > 0.0 {
                LONG_TTL_MS
            } else {
                default_ttl_ms
            };

            if turn.kind == TurnKind::CacheWarm {
                ttl_simulation.observed_prompt_cost +=
                    compute_observed_prompt_cost(&usage, pricing);
                let prev_reported_write = stream_states
                    .get(&turn.stream_key)
                    .map(|p| p.reported_cache_write)
                    .unwrap_or(false);
                stream_states.insert(
                    turn.stream_key.clone(),
                    StreamState {
                        prompt_tokens,
                        cached_tokens: usage.cache_read + usage.cache_write,
                        model: turn.model.clone(),
                        normalized_model,
                        timestamp_ms: turn.timestamp_ms,
                        ttl_ms: turn_ttl_ms,
                        reported_cache: true,
                        reported_cache_write: prev_reported_write || usage.cache_write > 0.0,
                    },
                );
                continue;
            }

            // Assistant turn
            turns_analyzed += 1;
            session_turns += 1;
            total_prompt_tokens += prompt_tokens;
            total_cache_read_tokens += usage.cache_read;
            total_cache_write_tokens += usage.cache_write;
            session_prompt_tokens += prompt_tokens;
            session_cache_read_tokens += usage.cache_read;

            let saved = compute_turn_saved_cost(&usage, pricing);
            total_saved_cost += saved;
            session_saved_cost += saved;

            let prev = stream_states.get(&turn.stream_key);
            let has_cache_signal = usage.cache_read + usage.cache_write > 0.0
                || prev.map(|p| p.reported_cache).unwrap_or(false);
            let expected_cached = match prev {
                Some(p) if p.reported_cache_write => p.cached_tokens,
                Some(p) => p.prompt_tokens,
                None => 0.0,
            };
            let invalidated_tokens = match prev {
                Some(_) => (expected_cached.min(prompt_tokens) - usage.cache_read).max(0.0),
                None => 0.0,
            };
            let uncached_tail_tokens = match prev {
                Some(p) if p.reported_cache_write => (p.prompt_tokens.min(prompt_tokens)
                    - usage.cache_read.max(expected_cached.min(prompt_tokens)))
                .max(0.0),
                _ => 0.0,
            };

            if let Some(p) = pricing {
                if supports_anthropic_ttl_tiers(&turn.model) && has_cache_signal {
                    ttl_simulation.observed_prompt_cost +=
                        compute_observed_prompt_cost(&usage, Some(p));
                    simulate_turn_pair(
                        prev,
                        turn,
                        prompt_tokens,
                        invalidated_tokens,
                        noise_floor,
                        p,
                        &mut ttl_simulation,
                    );
                }
            }

            let mut miss_cost = 0.0_f64;
            let mut miss_counted: usize = 0;
            let mut miss_tokens_counted = 0.0_f64;

            if let Some(prev) = prev {
                if has_cache_signal {
                    let idle_ms = if turn.timestamp_ms > 0.0 && prev.timestamp_ms > 0.0 {
                        (turn.timestamp_ms - prev.timestamp_ms).max(0.0)
                    } else {
                        0.0
                    };
                    let model_changed = normalized_model != prev.normalized_model;

                    if invalidated_tokens > noise_floor {
                        let cause = if model_changed {
                            CacheMissCause::ModelSwitch
                        } else if turn.timestamp_ms > 0.0
                            && prev.timestamp_ms > 0.0
                            && idle_ms > prev.ttl_ms
                        {
                            CacheMissCause::TtlExpired
                        } else {
                            CacheMissCause::PrefixMutation
                        };
                        let cost = compute_miss_wasted_cost(&usage, invalidated_tokens, pricing);
                        miss_cost += cost;
                        miss_counted += 1;
                        miss_tokens_counted += invalidated_tokens;

                        let key = cause.as_str();
                        if let Some(stat) = causes.get_mut(key) {
                            stat.count += 1;
                            stat.tokens += invalidated_tokens;
                            stat.cost += cost;
                        }
                        if let Some(stat) = session_causes.get_mut(key) {
                            stat.count += 1;
                            stat.tokens += invalidated_tokens;
                            stat.cost += cost;
                        }

                        total_miss_count += 1;
                        total_missed_tokens += invalidated_tokens;
                        total_wasted_cost += cost;

                        session_miss_count += 1;
                        session_missed_tokens += invalidated_tokens;
                        session_wasted_cost += cost;

                        all_misses.push(CacheMissEvent {
                            session_id: session.session_id.clone(),
                            source: session.source,
                            project: session.project.clone(),
                            timestamp_ms: turn.timestamp_ms,
                            model: turn.model.clone(),
                            previous_model: prev.model.clone(),
                            cause,
                            missed_tokens: invalidated_tokens,
                            wasted_cost: cost,
                            idle_ms,
                            prompt_tokens,
                            cache_read_tokens: usage.cache_read,
                        });
                    } else if uncached_tail_tokens > noise_floor && !model_changed {
                        let cost = compute_miss_wasted_cost(&usage, uncached_tail_tokens, pricing);
                        miss_cost += cost;
                        miss_counted += 1;
                        miss_tokens_counted += uncached_tail_tokens;

                        if let Some(stat) = causes.get_mut("uncached_tail") {
                            stat.count += 1;
                            stat.tokens += uncached_tail_tokens;
                            stat.cost += cost;
                        }
                        if let Some(stat) = session_causes.get_mut("uncached_tail") {
                            stat.count += 1;
                            stat.tokens += uncached_tail_tokens;
                            stat.cost += cost;
                        }

                        total_miss_count += 1;
                        total_missed_tokens += uncached_tail_tokens;
                        total_wasted_cost += cost;

                        session_miss_count += 1;
                        session_missed_tokens += uncached_tail_tokens;
                        session_wasted_cost += cost;

                        all_misses.push(CacheMissEvent {
                            session_id: session.session_id.clone(),
                            source: session.source,
                            project: session.project.clone(),
                            timestamp_ms: turn.timestamp_ms,
                            model: turn.model.clone(),
                            previous_model: prev.model.clone(),
                            cause: CacheMissCause::UncachedTail,
                            missed_tokens: uncached_tail_tokens,
                            wasted_cost: cost,
                            idle_ms,
                            prompt_tokens,
                            cache_read_tokens: usage.cache_read,
                        });
                    }
                }
            }

            let m_idx = match model_indices.get(&normalized_model) {
                Some(&i) => i,
                None => {
                    let i = models.len();
                    model_indices.insert(normalized_model.clone(), i);
                    models.push(ModelSummary {
                        model: normalized_model.clone(),
                        turns: 0,
                        prompt_tokens: 0.0,
                        cache_read_tokens: 0.0,
                        cache_write_tokens: 0.0,
                        hit_rate: 0.0,
                        miss_count: 0,
                        missed_tokens: 0.0,
                        wasted_cost: 0.0,
                        saved_cost: 0.0,
                    });
                    i
                }
            };
            let model_entry = &mut models[m_idx];
            model_entry.turns += 1;
            model_entry.prompt_tokens += prompt_tokens;
            model_entry.cache_read_tokens += usage.cache_read;
            model_entry.cache_write_tokens += usage.cache_write;
            model_entry.miss_count += miss_counted;
            model_entry.missed_tokens += miss_tokens_counted;
            model_entry.wasted_cost += miss_cost;
            model_entry.saved_cost += saved;

            let prev_reported_cache = prev.map(|p| p.reported_cache).unwrap_or(false);
            let prev_reported_write = prev.map(|p| p.reported_cache_write).unwrap_or(false);
            stream_states.insert(
                turn.stream_key.clone(),
                StreamState {
                    prompt_tokens,
                    cached_tokens: usage.cache_read + usage.cache_write,
                    model: turn.model.clone(),
                    normalized_model,
                    timestamp_ms: turn.timestamp_ms,
                    ttl_ms: turn_ttl_ms,
                    reported_cache: prev_reported_cache || (usage.cache_read + usage.cache_write > 0.0),
                    reported_cache_write: prev_reported_write || usage.cache_write > 0.0,
                },
            );
        }

        if session_turns == 0 {
            continue;
        }

        session_summaries.push(SessionSummary {
            session_id: session.session_id.clone(),
            source: session.source,
            project: session.project.clone(),
            file_path: session.file_path.clone(),
            started_at_ms,
            turns: session_turns,
            prompt_tokens: session_prompt_tokens,
            cache_read_tokens: session_cache_read_tokens,
            hit_rate: if session_prompt_tokens > 0.0 {
                session_cache_read_tokens / session_prompt_tokens
            } else {
                0.0
            },
            miss_count: session_miss_count,
            missed_tokens: session_missed_tokens,
            wasted_cost: session_wasted_cost,
            saved_cost: session_saved_cost,
            causes: session_causes,
        });

        let p_idx = match project_indices.get(&session.project) {
            Some(&i) => i,
            None => {
                let i = projects.len();
                project_indices.insert(session.project.clone(), i);
                projects.push(ProjectSummary {
                    project: session.project.clone(),
                    sessions: 0,
                    turns: 0,
                    hit_rate: 0.0,
                    miss_count: 0,
                    missed_tokens: 0.0,
                    wasted_cost: 0.0,
                    saved_cost: 0.0,
                });
                i
            }
        };
        let proj_entry = &mut projects[p_idx];
        proj_entry.sessions += 1;
        proj_entry.turns += session_turns;
        proj_entry.miss_count += session_miss_count;
        proj_entry.missed_tokens += session_missed_tokens;
        proj_entry.wasted_cost += session_wasted_cost;
        proj_entry.saved_cost += session_saved_cost;
    }

    let mut project_prompt_totals: HashMap<String, (f64, f64)> = HashMap::new();
    for s in &session_summaries {
        let entry = project_prompt_totals
            .entry(s.project.clone())
            .or_insert((0.0, 0.0));
        entry.0 += s.prompt_tokens;
        entry.1 += s.cache_read_tokens;
    }

    for m in &mut models {
        m.hit_rate = if m.prompt_tokens > 0.0 {
            m.cache_read_tokens / m.prompt_tokens
        } else {
            0.0
        };
    }
    models.sort_by(|a, b| {
        b.wasted_cost
            .total_cmp(&a.wasted_cost)
            .then_with(|| b.prompt_tokens.total_cmp(&a.prompt_tokens))
    });

    for p in &mut projects {
        if let Some(&(prompt, read)) = project_prompt_totals.get(&p.project) {
            p.hit_rate = if prompt > 0.0 { read / prompt } else { 0.0 };
        }
    }
    projects.sort_by(|a, b| {
        b.wasted_cost
            .total_cmp(&a.wasted_cost)
            .then_with(|| b.turns.cmp(&a.turns))
    });

    session_summaries.sort_by(|a, b| {
        b.wasted_cost
            .total_cmp(&a.wasted_cost)
            .then_with(|| b.missed_tokens.total_cmp(&a.missed_tokens))
    });
    all_misses.sort_by(|a, b| {
        b.wasted_cost
            .total_cmp(&a.wasted_cost)
            .then_with(|| b.missed_tokens.total_cmp(&a.missed_tokens))
    });

    ttl_simulation.savings1h_vs5m =
        ttl_simulation.simulated5m_cost - ttl_simulation.simulated1h_cost;
    ttl_simulation.recommended_ttl = if ttl_simulation.savings1h_vs5m > 0.01 {
        TtlTier::OneHour
    } else {
        TtlTier::FiveMin
    };

    AuditReport {
        scanned_files,
        sessions_analyzed: session_summaries.len(),
        turns_analyzed,
        total_prompt_tokens,
        total_cache_read_tokens,
        total_cache_write_tokens,
        overall_hit_rate: if total_prompt_tokens > 0.0 {
            total_cache_read_tokens / total_prompt_tokens
        } else {
            0.0
        },
        total_miss_count,
        total_missed_tokens,
        total_wasted_cost,
        total_saved_cost,
        causes,
        ttl_simulation,
        by_model: models,
        by_project: projects,
        top_sessions: session_summaries.into_iter().take(top_limit).collect(),
        recent_misses: all_misses.into_iter().take(top_limit).collect(),
    }
}
