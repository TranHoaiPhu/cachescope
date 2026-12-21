use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

use crate::analyzer::{analyze_sessions, DEFAULT_NOISE_FLOOR_TOKENS, LONG_TTL_MS, SHORT_TTL_MS};
use crate::cli::VERSION;
use crate::format::{format_duration, format_percent, format_report, format_tokens, format_usd};
use crate::parsers::{discover_session_files, parse_discovered_file};
use crate::time::{now_epoch_ms, parse_since};
use crate::types::{AuditOptions, AuditReport, ParsedSession};

const SUPPORTED_PROTOCOL_VERSIONS: [&str; 4] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
];
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";

fn read_only_annotations() -> Value {
    json!({
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
    })
}

fn tool_definitions() -> Value {
    let ann = read_only_annotations();
    json!([
        {
            "name": "audit_prompt_cache",
            "description": "Audit local Claude Code, Pi, and Codex CLI session transcripts for prompt cache hit rate, dollar waste by root cause (ttl_expired, prefix_mutation, uncached_tail, model_switch), and 5m vs 1h TTL break-even ROI.",
            "annotations": ann,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source": {
                        "type": "string",
                        "enum": ["all", "claude-code", "pi", "codex"],
                        "description": "Session source to scan (default: all)"
                    },
                    "since": {
                        "type": "string",
                        "description": "Only scan files modified since relative duration (e.g. 24h, 7d, 30d) or ISO date"
                    },
                    "project": {
                        "type": "string",
                        "description": "Filter sessions by project name substring"
                    },
                    "top": {
                        "type": "number",
                        "description": "Max top projects and misses to return (default: 5)"
                    },
                    "ttl": {
                        "type": "string",
                        "enum": ["5m", "1h"],
                        "description": "Default assumed cache TTL (default: 5m)"
                    },
                    "paths": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional explicit session file or directory paths"
                    }
                }
            }
        },
        {
            "name": "diagnose_cache_misses",
            "description": "Return the largest individual prompt cache misses across Claude Code, Pi, and Codex sessions along with concrete remediation recommendations.",
            "annotations": ann,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source": {
                        "type": "string",
                        "enum": ["all", "claude-code", "pi", "codex"],
                        "description": "Session source to scan (default: all)"
                    },
                    "since": {
                        "type": "string",
                        "description": "Time window (e.g. 24h, 7d, 30d)"
                    },
                    "project": {
                        "type": "string",
                        "description": "Filter by project substring"
                    },
                    "limit": {
                        "type": "number",
                        "description": "Number of largest misses to return (default: 10)"
                    }
                }
            }
        }
    ])
}

fn parse_source(raw: Option<&Value>) -> &'static str {
    match raw.and_then(|v| v.as_str()) {
        Some("claude-code") => "claude-code",
        Some("pi") => "pi",
        Some("codex") => "codex",
        _ => "all",
    }
}

fn load_sessions(args: &Value) -> Result<(Vec<ParsedSession>, usize), String> {
    let since_ms = match args.get("since").and_then(|v| v.as_str()) {
        Some(s) if !s.trim().is_empty() => Some(parse_since(s, now_epoch_ms())?),
        _ => None,
    };
    let paths: Vec<String> = args
        .get("paths")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let discovered = discover_session_files(parse_source(args.get("source")), &paths, since_ms, None);
    let project_filter = args
        .get("project")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_ascii_lowercase());

    let mut sessions: Vec<ParsedSession> = Vec::new();
    for file in &discovered {
        let Some(parsed) = parse_discovered_file(file) else {
            continue;
        };
        if let Some(ref needle) = project_filter {
            if !parsed.project.to_ascii_lowercase().contains(needle) {
                continue;
            }
        }
        sessions.push(parsed);
    }
    Ok((sessions, discovered.len()))
}

fn build_recommendations(report: &AuditReport) -> Vec<String> {
    let mut recs: Vec<String> = Vec::new();
    if report.ttl_simulation.savings1h_vs5m > 0.05 {
        recs.push(format!(
            "Switch Claude sessions to 1h cache TTL (e.g. PI_CACHE_RETENTION=long): projected savings ~{} across {} pauses in the 5m..1h window.",
            format_usd(report.ttl_simulation.savings1h_vs5m),
            report.ttl_simulation.avoidable_misses
        ));
    }
    if let Some(ut) = report.causes.get("uncached_tail") {
        if ut.cost > 0.05 {
            recs.push(format!(
                "Uncached tail cost {} ({} turns): check whether a proxy/gateway strips cache_control blocks on recent messages or if message-level cache breakpoints are disabled.",
                format_usd(ut.cost),
                ut.count
            ));
        }
    }
    if let Some(pm) = report.causes.get("prefix_mutation") {
        if pm.cost > 0.05 {
            recs.push(format!(
                "In-TTL prefix mutations cost {} ({} turns): avoid dynamic timestamps in system prompts, frequent mid-session MCP tool changes, or rewriting earlier turns.",
                format_usd(pm.cost),
                pm.count
            ));
        }
    }
    if let Some(ms) = report.causes.get("model_switch") {
        if ms.cost > 0.05 {
            recs.push(format!(
                "Mid-session model switches cost {} ({} turns): start a fresh session or compact before switching models on large contexts.",
                format_usd(ms.cost),
                ms.count
            ));
        }
    }
    if recs.is_empty() {
        recs.push(
            "Prompt cache health looks strong; no major waste patterns detected in this window."
                .to_string(),
        );
    }
    recs
}

pub fn handle_mcp_request(request: &Value) -> Option<Value> {
    // Notifications (missing `id`) require no response.
    let id = request.get("id")?.clone();
    let method = request.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = request.get("params");

    if method == "initialize" {
        let requested = params
            .and_then(|p| p.get("protocolVersion"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let negotiated = if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
            requested
        } else {
            DEFAULT_PROTOCOL_VERSION
        };
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": negotiated,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "cachescope", "version": VERSION }
            }
        }));
    }

    if method == "ping" {
        return Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
    }

    if method == "tools/list" {
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tool_definitions() }
        }));
    }

    if method == "tools/call" {
        let tool_name = params
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let empty = json!({});
        let tool_args = params
            .and_then(|p| p.get("arguments"))
            .filter(|v| v.is_object())
            .unwrap_or(&empty);

        let result = match tool_name {
            "audit_prompt_cache" => match load_sessions(tool_args) {
                Ok((sessions, scanned_files)) => {
                    let top_limit = tool_args
                        .get("top")
                        .and_then(|v| v.as_f64())
                        .filter(|n| n.is_finite() && *n >= 1.0)
                        .map(|n| n.floor() as usize)
                        .unwrap_or(5);
                    let default_ttl_ms = if tool_args.get("ttl").and_then(|v| v.as_str()) == Some("1h") {
                        LONG_TTL_MS
                    } else {
                        SHORT_TTL_MS
                    };
                    let report = analyze_sessions(
                        &sessions,
                        AuditOptions {
                            noise_floor_tokens: DEFAULT_NOISE_FLOOR_TOKENS,
                            default_ttl_ms,
                            top_limit,
                        },
                        scanned_files,
                    );
                    let recs = build_recommendations(&report);
                    let rec_lines: Vec<String> = recs.iter().map(|r| format!("- {r}")).collect();
                    let text = format!(
                        "{}\n\nRecommendations:\n{}",
                        format_report(&report, false, top_limit),
                        rec_lines.join("\n")
                    );
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": report
                        }
                    })
                }
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": err }]
                    }
                }),
            },
            "diagnose_cache_misses" => match load_sessions(tool_args) {
                Ok((sessions, scanned_files)) => {
                    let limit = tool_args
                        .get("limit")
                        .and_then(|v| v.as_f64())
                        .filter(|n| n.is_finite() && *n >= 1.0)
                        .map(|n| n.floor() as usize)
                        .unwrap_or(10);
                    let report = analyze_sessions(
                        &sessions,
                        AuditOptions {
                            noise_floor_tokens: DEFAULT_NOISE_FLOOR_TOKENS,
                            default_ttl_ms: SHORT_TTL_MS,
                            top_limit: limit,
                        },
                        scanned_files,
                    );
                    let recs = build_recommendations(&report);
                    let mut lines: Vec<String> = Vec::new();
                    lines.push(format!(
                        "Hit rate: {} | Waste: {} ({} misses across {} sessions)",
                        format_percent(report.overall_hit_rate),
                        format_usd(report.total_wasted_cost),
                        report.total_miss_count,
                        report.sessions_analyzed
                    ));
                    lines.push(String::new());
                    for (idx, m) in report.recent_misses.iter().enumerate() {
                        lines.push(format!(
                            "{}. [{}] {} | {} | {} tok ({}) | idle {} | {}",
                            idx + 1,
                            m.source.as_str(),
                            m.project,
                            m.cause.as_str(),
                            format_tokens(m.missed_tokens),
                            format_usd(m.wasted_cost),
                            format_duration(m.idle_ms),
                            m.model
                        ));
                    }
                    lines.push(String::new());
                    lines.push("Recommendations:".to_string());
                    for r in &recs {
                        lines.push(format!("- {r}"));
                    }
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": lines.join("\n") }],
                            "structuredContent": {
                                "misses": report.recent_misses,
                                "causes": report.causes,
                                "ttlSimulation": report.ttl_simulation,
                                "recommendations": recs
                            }
                        }
                    })
                }
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": err }]
                    }
                }),
            },
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Unknown tool: {tool_name}") }
            }),
        };
        return Some(result);
    }

    Some(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32601, "message": format!("Method not found: {method}") }
    }))
}

pub fn start_mcp_server() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            break;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(trimmed) {
            Ok(req) => handle_mcp_request(&req),
            Err(_) => Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": "Parse error" }
            })),
        };
        if let Some(resp) = response {
            if let Ok(encoded) = serde_json::to_string(&resp) {
                let _ = writeln!(out, "{encoded}");
                let _ = out.flush();
            }
        }
    }
}
