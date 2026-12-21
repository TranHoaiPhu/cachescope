use cachescope::{
    analyze_sessions, get_model_pricing, handle_mcp_request, parse_claude_session_content,
    parse_codex_session_content, parse_pi_session_content, AuditOptions, LONG_TTL_MS, SHORT_TTL_MS,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const CLAUDE_FIXTURE: &str = r#"{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:00:00.000Z","message":{"id":"m1","role":"assistant","model":"claude-opus-4-1-20250805","usage":{"input_tokens":500,"output_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":20000,"cache_creation":{"ephemeral_5m_input_tokens":20000,"ephemeral_1h_input_tokens":0}}}}
{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:00:02.000Z","message":{"id":"m1","role":"assistant","model":"claude-opus-4-1-20250805","usage":{"input_tokens":500,"output_tokens":200,"cache_read_input_tokens":0,"cache_creation_input_tokens":20000,"cache_creation":{"ephemeral_5m_input_tokens":20000,"ephemeral_1h_input_tokens":0}}}}
{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:02:00.000Z","message":{"id":"m2","role":"assistant","model":"claude-opus-4-1-20250805","usage":{"input_tokens":15000,"output_tokens":120,"cache_read_input_tokens":5000,"cache_creation_input_tokens":0}}}
{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:20:00.000Z","message":{"id":"m3","role":"assistant","model":"claude-opus-4-1-20250805","usage":{"input_tokens":500,"output_tokens":80,"cache_read_input_tokens":0,"cache_creation_input_tokens":20000,"cache_creation":{"ephemeral_5m_input_tokens":20000,"ephemeral_1h_input_tokens":0}}}}
{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:21:00.000Z","message":{"id":"m4","role":"assistant","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":10000,"output_tokens":50,"cache_read_input_tokens":0,"cache_creation_input_tokens":10000}}}
{"type":"assistant","sessionId":"cc-1","cwd":"/work/api-gateway","timestamp":"2026-12-01T10:22:00.000Z","isSidechain":true,"agentId":"sub-1","message":{"id":"s1","role":"assistant","model":"claude-opus-4-6","usage":{"input_tokens":1000,"output_tokens":20,"cache_read_input_tokens":8000,"cache_creation_input_tokens":0}}}
"#;

const PI_FIXTURE: &str = r#"{"type":"session","id":"pi-1","cwd":"/work/web-dashboard"}
{"type":"message","id":"a1","parentId":null,"timestamp":"2026-12-01T11:00:00.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-opus-4-6","timestamp":1796122800000,"usage":{"input":1000,"output":50,"cacheRead":0,"cacheWrite":10000,"cost":{"input":0.005,"output":0.001,"cacheRead":0,"cacheWrite":0.0625,"total":0.0685}}}}
{"type":"message","id":"dead","parentId":"a1","timestamp":"2026-12-01T11:01:00.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-opus-4-6","timestamp":1796122860000,"usage":{"input":50000,"output":50,"cacheRead":0,"cacheWrite":0}}}
{"type":"usage","id":"w1","parentId":"a1","kind":"cache_warm","timestamp":"2026-12-01T11:04:00.000Z","provider":"anthropic","model":"claude-opus-4-6","usage":{"input":0,"output":0,"cacheRead":10000,"cacheWrite":500}}
{"type":"message","id":"a2","parentId":"w1","timestamp":"2026-12-01T11:06:00.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-opus-4-6","timestamp":1796123160000,"usage":{"input":2000,"output":50,"cacheRead":5000,"cacheWrite":0,"cost":{"input":0.01,"output":0.001,"cacheRead":0.0025,"cacheWrite":0,"total":0.0135}}}}
"#;

const CODEX_FIXTURE: &str = r#"{"type":"session_meta","timestamp":"2026-12-01T12:00:00.000Z","payload":{"session_id":"cx-1","cwd":"/work/cli-tool","model_provider":"openai"}}
{"type":"turn_context","timestamp":"2026-12-01T12:00:00.000Z","payload":{"model":"gpt-5"}}
{"type":"event_msg","timestamp":"2026-12-01T12:00:05.000Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10000,"cached_input_tokens":0,"output_tokens":100},"total_token_usage":{"total_tokens":10100}}}}
{"type":"event_msg","timestamp":"2026-12-01T12:00:06.000Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10000,"cached_input_tokens":0,"output_tokens":100},"total_token_usage":{"total_tokens":10100}}}}
{"type":"event_msg","timestamp":"2026-12-01T12:01:00.000Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":12000,"cached_input_tokens":4000,"output_tokens":200},"total_token_usage":{"total_tokens":22300}}}}
"#;

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn approx_eq(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn pricing_distinguishes_opus_41_and_46_with_prefixes() {
    let p41 = get_model_pricing("us.anthropic.claude-opus-4-1-20250805-v1:0").unwrap();
    assert!(approx_eq(p41.input, 15.0));
    assert!(approx_eq(p41.cache_write_1h, 30.0));

    let p46 = get_model_pricing("global.anthropic.claude-opus-4-6-v1:0").unwrap();
    assert!(approx_eq(p46.input, 5.0));
    assert!(approx_eq(p46.cache_write_5m, 6.25));
}

#[test]
fn parsers_handle_dedup_tree_walk_and_cumulative_totals() {
    let cc = parse_claude_session_content(CLAUDE_FIXTURE, "cc.jsonl").unwrap();
    assert_eq!(cc.project, "api-gateway");
    assert_eq!(cc.turns.len(), 5);
    assert!(approx_eq(cc.turns[0].usage.unwrap().output, 200.0));

    let pi = parse_pi_session_content(PI_FIXTURE, "pi.jsonl").unwrap();
    assert_eq!(pi.project, "web-dashboard");
    assert_eq!(pi.turns.len(), 3); // a1, cache_warm, a2 (dead branch discarded)

    let cx = parse_codex_session_content(CODEX_FIXTURE, "rollout-1.jsonl").unwrap();
    assert_eq!(cx.project, "cli-tool");
    assert_eq!(cx.turns.len(), 2);
    assert!(approx_eq(cx.turns[1].usage.unwrap().input, 8000.0));
    assert!(approx_eq(cx.turns[1].usage.unwrap().cache_read, 4000.0));
}

#[test]
fn analyzer_and_mcp_work_end_to_end() {
    let cc = parse_claude_session_content(CLAUDE_FIXTURE, "cc.jsonl").unwrap();
    let report = analyze_sessions(
        &[cc],
        AuditOptions {
            noise_floor_tokens: 1024.0,
            default_ttl_ms: SHORT_TTL_MS,
            top_limit: 5,
        },
        1,
    );
    assert_eq!(report.turns_analyzed, 5);
    assert_eq!(report.causes["prefix_mutation"].count, 1);
    assert_eq!(report.causes["ttl_expired"].count, 1);
    assert_eq!(report.causes["model_switch"].count, 1);
    assert!(report.ttl_simulation.avoidable_misses >= 1);

    let init = handle_mcp_request(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-11-25" }
    }))
    .unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-11-25");

    assert!(handle_mcp_request(&json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    }))
    .is_none());

    let tools = handle_mcp_request(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list"
    }))
    .unwrap();
    let list = tools["result"]["tools"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["annotations"]["readOnlyHint"], true);

    let _ = LONG_TTL_MS;
}

#[test]
fn cli_exits_2_when_waste_exceeds_max_waste() {
    let dir = temp_dir("cachescope-rust-cli");
    let cc_path = dir.join("cc.jsonl");
    fs::write(&cc_path, CLAUDE_FIXTURE).unwrap();

    let mut out = Vec::new();
    let mut err = Vec::new();
    let args = vec![
        cc_path.to_string_lossy().to_string(),
        "--source".to_string(),
        "claude-code".to_string(),
        "--json".to_string(),
        "--max-waste".to_string(),
        "0.01".to_string(),
    ];
    let code = cachescope::cli::run_cli_with_io(&args, &mut out, &mut err, false);
    assert_eq!(code, 2, "stderr: {}", String::from_utf8_lossy(&err));
    let parsed: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(parsed["turnsAnalyzed"], 5);
    assert!(parsed["ttlSimulation"]["savings1hVs5m"].is_number());
    assert!(parsed["ttlSimulation"]["simulated5mCost"].is_number());
    assert!(parsed["ttlSimulation"]["simulated1hCost"].is_number());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn differential_parity_with_node_oracle() {
    let cli_js = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dist")
        .join("cli.js");
    if !cli_js.exists() {
        eprintln!("Skipping differential parity: dist/cli.js not built");
        return;
    }
    let dir = temp_dir("cachescope-rust-parity");
    let cc_path = dir.join("cc.jsonl");
    let pi_path = dir.join("pi.jsonl");
    let cx_path = dir.join("rollout-cx.jsonl");
    fs::write(&cc_path, CLAUDE_FIXTURE).unwrap();
    fs::write(&pi_path, PI_FIXTURE).unwrap();
    fs::write(&cx_path, CODEX_FIXTURE).unwrap();

    let mut out = Vec::new();
    let mut err = Vec::new();
    let args = vec![
        cc_path.to_string_lossy().to_string(),
        pi_path.to_string_lossy().to_string(),
        cx_path.to_string_lossy().to_string(),
        "--json".to_string(),
    ];
    let code = cachescope::cli::run_cli_with_io(&args, &mut out, &mut err, false);
    assert_eq!(code, 0, "rust stderr: {}", String::from_utf8_lossy(&err));
    let rust_report: Value = serde_json::from_slice(&out).unwrap();

    let node_out = Command::new("node")
        .arg(&cli_js)
        .arg(&cc_path)
        .arg(&pi_path)
        .arg(&cx_path)
        .arg("--json")
        .output();
    let Ok(node_out) = node_out else {
        eprintln!("Skipping differential parity: node unavailable");
        let _ = fs::remove_dir_all(&dir);
        return;
    };
    assert!(
        node_out.status.success(),
        "node stderr: {}",
        String::from_utf8_lossy(&node_out.stderr)
    );
    let node_report: Value = serde_json::from_slice(&node_out.stdout).unwrap();

    assert_eq!(rust_report["sessionsAnalyzed"], node_report["sessionsAnalyzed"]);
    assert_eq!(rust_report["turnsAnalyzed"], node_report["turnsAnalyzed"]);
    assert!(approx_eq(
        rust_report["totalPromptTokens"].as_f64().unwrap(),
        node_report["totalPromptTokens"].as_f64().unwrap()
    ));
    assert!(approx_eq(
        rust_report["totalCacheReadTokens"].as_f64().unwrap(),
        node_report["totalCacheReadTokens"].as_f64().unwrap()
    ));
    assert_eq!(rust_report["totalMissCount"], node_report["totalMissCount"]);
    assert!(approx_eq(
        rust_report["totalMissedTokens"].as_f64().unwrap(),
        node_report["totalMissedTokens"].as_f64().unwrap()
    ));
    assert!(approx_eq(
        rust_report["totalWastedCost"].as_f64().unwrap(),
        node_report["totalWastedCost"].as_f64().unwrap()
    ));
    assert!(approx_eq(
        rust_report["totalSavedCost"].as_f64().unwrap(),
        node_report["totalSavedCost"].as_f64().unwrap()
    ));
    assert!(approx_eq(
        rust_report["ttlSimulation"]["savings1hVs5m"].as_f64().unwrap(),
        node_report["ttlSimulation"]["savings1hVs5m"].as_f64().unwrap()
    ));
    assert_eq!(
        rust_report["ttlSimulation"]["recommendedTtl"],
        node_report["ttlSimulation"]["recommendedTtl"]
    );
    for cause in ["ttl_expired", "prefix_mutation", "uncached_tail", "model_switch"] {
        assert_eq!(
            rust_report["causes"][cause]["count"],
            node_report["causes"][cause]["count"],
            "cause count mismatch for {cause}"
        );
        assert!(
            approx_eq(
                rust_report["causes"][cause]["tokens"].as_f64().unwrap(),
                node_report["causes"][cause]["tokens"].as_f64().unwrap()
            ),
            "cause tokens mismatch for {cause}"
        );
        assert!(
            approx_eq(
                rust_report["causes"][cause]["cost"].as_f64().unwrap(),
                node_report["causes"][cause]["cost"].as_f64().unwrap()
            ),
            "cause cost mismatch for {cause}"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}
