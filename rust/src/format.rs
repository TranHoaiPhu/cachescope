use crate::types::AuditReport;

fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

pub fn format_tokens(n: f64) -> String {
    if n >= 1_000_000.0 {
        format!("{:.2}M", n / 1_000_000.0)
    } else if n >= 1_000.0 {
        format!("{:.1}k", n / 1_000.0)
    } else {
        format!("{}", js_round(n) as i64)
    }
}

pub fn format_usd(n: f64) -> String {
    let abs = n.abs();
    let sign = if n < 0.0 { "-" } else { "" };
    if abs >= 1.0 {
        format!("{sign}${abs:.2}")
    } else if abs >= 0.01 {
        format!("{sign}${abs:.3}")
    } else {
        format!("{sign}${abs:.4}")
    }
}

pub fn format_percent(ratio: f64) -> String {
    format!("{:.1}%", ratio * 100.0)
}

pub fn format_duration(ms: f64) -> String {
    if ms < 1000.0 {
        return format!("{}ms", js_round(ms) as i64);
    }
    let total_seconds = js_round(ms / 1000.0) as i64;
    let hours = total_seconds / 3600;
    let minutes = (total_seconds % 3600) / 60;
    let seconds = total_seconds % 60;
    if hours > 0 {
        format!("{hours}h {minutes}m")
    } else if minutes > 0 {
        format!("{minutes}m {seconds}s")
    } else {
        format!("{seconds}s")
    }
}

fn pad_right(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count >= width {
        text.chars().take(width).collect()
    } else {
        let mut out = String::with_capacity(text.len() + (width - count));
        out.push_str(text);
        for _ in 0..(width - count) {
            out.push(' ');
        }
        out
    }
}

fn pad_left(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count >= width {
        text.to_string()
    } else {
        let mut out = String::with_capacity(text.len() + (width - count));
        for _ in 0..(width - count) {
            out.push(' ');
        }
        out.push_str(text);
        out
    }
}

fn style(text: &str, code: &str, color: bool) -> String {
    if color {
        format!("\x1b[{code}m{text}\x1b[0m")
    } else {
        text.to_string()
    }
}

pub fn format_report(report: &AuditReport, color: bool, top_limit: usize) -> String {
    let bold = |s: &str| style(s, "1", color);
    let dim = |s: &str| style(s, "2", color);
    let green = |s: &str| style(s, "32", color);
    let red = |s: &str| style(s, "31", color);
    let yellow = |s: &str| style(s, "33", color);

    let mut lines: Vec<String> = Vec::new();
    lines.push(bold("cachescope — Prompt Cache Audit"));
    lines.push(dim(&format!(
        "Sessions: {} (scanned {} files) | Turns: {}",
        report.sessions_analyzed, report.scanned_files, report.turns_analyzed
    )));
    lines.push(String::new());

    if report.turns_analyzed == 0 {
        lines.push("No assistant turns with token usage were found.".to_string());
        return lines.join("\n");
    }

    lines.push(format!(
        "Cache hit rate: {}  ({} read / {} prompt)",
        bold(&format_percent(report.overall_hit_rate)),
        format_tokens(report.total_cache_read_tokens),
        format_tokens(report.total_prompt_tokens)
    ));
    let waste_str = if report.total_wasted_cost > 0.0 {
        red(&format_usd(report.total_wasted_cost))
    } else {
        format_usd(0.0)
    };
    lines.push(format!(
        "Saved by cache: {}  |  Cache waste: {} ({} misses, {} tokens re-billed)",
        green(&format_usd(report.total_saved_cost)),
        waste_str,
        report.total_miss_count,
        format_tokens(report.total_missed_tokens)
    ));

    lines.push(String::new());
    lines.push(bold("Waste by Cause"));
    let causes: [(&str, &str); 4] = [
        ("ttl_expired", "TTL expired (>5m idle)"),
        ("prefix_mutation", "Prefix mutation (within TTL)"),
        ("uncached_tail", "Uncached tail (no breakpoint)"),
        ("model_switch", "Model switch"),
    ];
    for (key, label) in causes {
        if let Some(entry) = report.causes.get(key) {
            let share = if report.total_missed_tokens > 0.0 {
                entry.tokens / report.total_missed_tokens
            } else {
                0.0
            };
            lines.push(format!(
                "  {} {} misses  {} tok  {}  {}",
                pad_right(label, 30),
                pad_left(&entry.count.to_string(), 5),
                pad_left(&format_tokens(entry.tokens), 8),
                pad_left(&format_percent(share), 6),
                pad_left(&format_usd(entry.cost), 9)
            ));
        }
    }

    let sim = &report.ttl_simulation;
    if sim.simulated5m_cost > 0.0 || sim.simulated1h_cost > 0.0 {
        lines.push(String::new());
        lines.push(bold("5m vs 1h TTL Simulation (Claude models)"));
        lines.push(format!(
            "  Simulated 5m TTL prompt spend : {}",
            format_usd(sim.simulated5m_cost)
        ));
        lines.push(format!(
            "  Simulated 1h TTL prompt spend : {}",
            format_usd(sim.simulated1h_cost)
        ));
        lines.push(format!(
            "  Misses in 5m..1h idle window  : {} ({} tokens)",
            sim.avoidable_misses,
            format_tokens(sim.avoidable_missed_tokens)
        ));
        let verdict = if sim.savings1h_vs5m > 0.01 {
            green(&format!(
                "Switch to 1h TTL saves ~{} on this workload",
                format_usd(sim.savings1h_vs5m)
            ))
        } else if sim.savings1h_vs5m < -0.01 {
            yellow(&format!(
                "Keep 5m TTL (1h write premium would cost ~{} extra)",
                format_usd(-sim.savings1h_vs5m)
            ))
        } else {
            "Break-even between 5m and 1h TTL".to_string()
        };
        lines.push(format!("  Recommendation                : {verdict}"));
    }

    if !report.by_model.is_empty() {
        lines.push(String::new());
        lines.push(bold("By Model"));
        lines.push(dim(&format!(
            "  {} {} {} {} {} {}",
            pad_right("Model", 30),
            pad_left("Turns", 6),
            pad_left("Hit%", 7),
            pad_left("Misses", 7),
            pad_left("Wasted", 9),
            pad_left("Saved", 9)
        )));
        for m in report.by_model.iter().take(8) {
            lines.push(format!(
                "  {} {} {} {} {} {}",
                pad_right(&m.model, 30),
                pad_left(&m.turns.to_string(), 6),
                pad_left(&format_percent(m.hit_rate), 7),
                pad_left(&m.miss_count.to_string(), 7),
                pad_left(&format_usd(m.wasted_cost), 9),
                pad_left(&format_usd(m.saved_cost), 9)
            ));
        }
    }

    if !report.by_project.is_empty() {
        lines.push(String::new());
        lines.push(bold("Top Projects by Waste"));
        lines.push(dim(&format!(
            "  {} {} {} {} {} {}",
            pad_right("Project", 28),
            pad_left("Sess", 5),
            pad_left("Hit%", 7),
            pad_left("Misses", 7),
            pad_left("Wasted", 9),
            pad_left("Saved", 9)
        )));
        for p in report.by_project.iter().take(top_limit) {
            lines.push(format!(
                "  {} {} {} {} {} {}",
                pad_right(&p.project, 28),
                pad_left(&p.sessions.to_string(), 5),
                pad_left(&format_percent(p.hit_rate), 7),
                pad_left(&p.miss_count.to_string(), 7),
                pad_left(&format_usd(p.wasted_cost), 9),
                pad_left(&format_usd(p.saved_cost), 9)
            ));
        }
    }

    let top_misses: Vec<_> = report.recent_misses.iter().take(top_limit).collect();
    if !top_misses.is_empty() {
        lines.push(String::new());
        lines.push(bold("Largest Cache Misses"));
        for miss in top_misses {
            let idle_text = if miss.idle_ms > 0.0 {
                format!("idle {}", format_duration(miss.idle_ms))
            } else {
                "immediate".to_string()
            };
            lines.push(format!(
                "  {} {} {} tok  {}  {}",
                pad_right(&miss.project, 20),
                pad_right(miss.cause.as_str(), 16),
                pad_left(&format_tokens(miss.missed_tokens), 8),
                pad_left(&format_usd(miss.wasted_cost), 8),
                dim(&format!("{idle_text} ({})", miss.model))
            ));
        }
    }

    lines.join("\n")
}
