use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::time::parse_timestamp_ms;
use crate::types::{ParsedSession, ParsedTurn, ReportedCost, SessionSource, TurnKind, TurnUsage};

#[derive(Debug, Clone)]
pub struct DiscoveredFile {
    pub file_path: String,
    pub source: SessionSource,
    pub mtime_ms: f64,
}

fn as_non_negative(value: Option<&Value>) -> f64 {
    match value.and_then(|v| v.as_f64()) {
        Some(n) if n.is_finite() && n > 0.0 => n,
        _ => 0.0,
    }
}

fn as_non_empty_str<'a>(value: Option<&'a Value>) -> Option<&'a str> {
    value.and_then(|v| v.as_str()).filter(|s| !s.is_empty())
}

fn path_leaf(raw: &str) -> &str {
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "";
    }
    match trimmed.rfind(['/', '\\']) {
        Some(idx) => &trimmed[idx + 1..],
        None => trimmed,
    }
}

fn file_stem_jsonl(file_path: &str) -> String {
    let leaf = path_leaf(file_path);
    leaf.strip_suffix(".jsonl").unwrap_or(leaf).to_string()
}

fn derive_project_name(cwd: Option<&str>, file_path: &str) -> String {
    if let Some(dir) = cwd {
        if !dir.trim().is_empty() {
            let leaf = path_leaf(dir);
            if !leaf.is_empty() {
                return leaf.to_string();
            }
        }
    }
    let parent = Path::new(file_path)
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !parent.is_empty() {
        parent.to_string()
    } else {
        "unknown".to_string()
    }
}

fn parse_record_ts(record: &Value) -> f64 {
    record
        .get("timestamp")
        .and_then(|v| v.as_str())
        .and_then(parse_timestamp_ms)
        .unwrap_or(0.0)
}

pub fn parse_claude_session_content(content: &str, file_path: &str) -> Option<ParsedSession> {
    let mut session_id = file_stem_jsonl(file_path);
    let mut cwd: Option<String> = None;
    let mut turns: Vec<ParsedTurn> = Vec::new();
    let mut message_index_by_key: HashMap<String, usize> = HashMap::new();

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        if let Some(sid) = as_non_empty_str(record.get("sessionId")) {
            session_id = sid.to_string();
        }
        if cwd.is_none() {
            if let Some(c) = as_non_empty_str(record.get("cwd")) {
                cwd = Some(c.to_string());
            }
        }

        let is_sidechain = record
            .get("isSidechain")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let stream_key = if is_sidechain {
            let agent_id = record
                .get("agentId")
                .and_then(|v| v.as_str())
                .unwrap_or("sub");
            format!("sidechain:{agent_id}")
        } else {
            "main".to_string()
        };

        let rec_type = record.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let subtype = record.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
        if rec_type == "system"
            && (subtype == "compact_boundary" || subtype == "microcompact_boundary")
        {
            turns.push(ParsedTurn {
                kind: TurnKind::Reset,
                timestamp_ms: parse_record_ts(&record),
                model: String::new(),
                provider: None,
                usage: None,
                stream_key,
                id: None,
            });
            continue;
        }

        if rec_type != "assistant" {
            continue;
        }
        let Some(message) = record.get("message") else {
            continue;
        };
        let Some(usage) = message.get("usage") else {
            continue;
        };
        let Some(model) = as_non_empty_str(message.get("model")) else {
            continue;
        };
        if model == "<synthetic>" {
            continue;
        }

        let input = as_non_negative(usage.get("input_tokens"));
        let output = as_non_negative(usage.get("output_tokens"));
        let cache_read = as_non_negative(usage.get("cache_read_input_tokens"));
        let cache_write = as_non_negative(usage.get("cache_creation_input_tokens"));
        let cache_write_1h = usage
            .get("cache_creation")
            .map(|cc| as_non_negative(cc.get("ephemeral_1h_input_tokens")))
            .unwrap_or(0.0);
        if input + cache_read + cache_write <= 0.0 {
            continue;
        }

        let msg_id = as_non_empty_str(message.get("id")).map(|s| s.to_string());
        let turn_id = msg_id
            .clone()
            .or_else(|| as_non_empty_str(record.get("uuid")).map(|s| s.to_string()));

        let turn = ParsedTurn {
            kind: TurnKind::Assistant,
            timestamp_ms: parse_record_ts(&record),
            model: model.to_string(),
            provider: Some("anthropic".to_string()),
            stream_key: stream_key.clone(),
            id: turn_id,
            usage: Some(TurnUsage {
                input,
                output,
                cache_read,
                cache_write,
                cache_write_1h,
                reported_cost: None,
            }),
        };

        if let Some(mid) = msg_id {
            let dedupe_key = format!("{stream_key}::{mid}");
            if let Some(&existing_idx) = message_index_by_key.get(&dedupe_key) {
                let prev_score = turns[existing_idx]
                    .usage
                    .map(|u| u.input + u.cache_read + u.cache_write + u.output)
                    .unwrap_or(0.0);
                let next_score = input + cache_read + cache_write + output;
                if next_score >= prev_score {
                    turns[existing_idx] = turn;
                }
                continue;
            }
            message_index_by_key.insert(dedupe_key, turns.len());
        }

        turns.push(turn);
    }

    if !turns.iter().any(|t| t.kind == TurnKind::Assistant) {
        return None;
    }

    Some(ParsedSession {
        source: SessionSource::ClaudeCode,
        session_id,
        file_path: file_path.to_string(),
        project: derive_project_name(cwd.as_deref(), file_path),
        turns,
    })
}

pub fn parse_claude_session_file(file_path: &str) -> Option<ParsedSession> {
    let content = fs::read_to_string(file_path).ok()?;
    parse_claude_session_content(&content, file_path)
}

fn extract_pi_usage(raw: Option<&Value>) -> Option<TurnUsage> {
    let raw = raw?;
    let input = as_non_negative(raw.get("input"));
    let output = as_non_negative(raw.get("output"));
    let cache_read = as_non_negative(raw.get("cacheRead"));
    let cache_write = as_non_negative(raw.get("cacheWrite"));
    let cache_write_1h = as_non_negative(raw.get("cacheWrite1h"));
    if input + cache_read + cache_write <= 0.0 {
        return None;
    }

    let reported_cost = raw.get("cost").and_then(|cost| {
        let c_in = as_non_negative(cost.get("input"));
        let c_out = as_non_negative(cost.get("output"));
        let c_read = as_non_negative(cost.get("cacheRead"));
        let c_write = as_non_negative(cost.get("cacheWrite"));
        let c_total = as_non_negative(cost.get("total"));
        if c_in > 0.0 || c_read > 0.0 || c_write > 0.0 || c_total > 0.0 {
            Some(ReportedCost {
                input: c_in,
                output: c_out,
                cache_read: c_read,
                cache_write: c_write,
                total: c_total,
            })
        } else {
            None
        }
    });

    Some(TurnUsage {
        input,
        output,
        cache_read,
        cache_write,
        cache_write_1h,
        reported_cost,
    })
}

pub fn parse_pi_session_content(content: &str, file_path: &str) -> Option<ParsedSession> {
    let mut session_id = file_stem_jsonl(file_path);
    let mut cwd: Option<String> = None;
    let mut entries: Vec<Value> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut last_leaf_id: Option<String> = None;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let rec_type = record.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if rec_type == "session" {
            if let Some(id) = as_non_empty_str(record.get("id")) {
                session_id = id.to_string();
            }
            if let Some(c) = as_non_empty_str(record.get("cwd")) {
                cwd = Some(c.to_string());
            }
            continue;
        }

        let idx = entries.len();
        if let Some(id) = as_non_empty_str(record.get("id")) {
            by_id.insert(id.to_string(), idx);
            last_leaf_id = Some(id.to_string());
        }
        entries.push(record);
    }

    let ordered_indices: Vec<usize> = if let Some(leaf) = last_leaf_id {
        let mut branch: Vec<usize> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut cur_id: Option<String> = Some(leaf);
        while let Some(id) = cur_id {
            if seen.contains(&id) {
                break;
            }
            let Some(&idx) = by_id.get(&id) else {
                break;
            };
            seen.insert(id);
            branch.push(idx);
            cur_id = as_non_empty_str(entries[idx].get("parentId")).map(|s| s.to_string());
        }
        branch.reverse();
        branch
    } else {
        (0..entries.len()).collect()
    };

    let mut turns: Vec<ParsedTurn> = Vec::new();
    for idx in ordered_indices {
        let record = &entries[idx];
        let rec_type = record.get("type").and_then(|v| v.as_str()).unwrap_or("");

        if rec_type == "compaction" || rec_type == "branch_summary" {
            turns.push(ParsedTurn {
                kind: TurnKind::Reset,
                timestamp_ms: parse_record_ts(record),
                model: String::new(),
                provider: None,
                usage: None,
                stream_key: "main".to_string(),
                id: None,
            });
            continue;
        }

        if rec_type == "usage" && record.get("kind").and_then(|v| v.as_str()) == Some("cache_warm") {
            let Some(usage) = extract_pi_usage(record.get("usage")) else {
                continue;
            };
            let Some(model) = as_non_empty_str(record.get("model")) else {
                continue;
            };
            turns.push(ParsedTurn {
                kind: TurnKind::CacheWarm,
                timestamp_ms: parse_record_ts(record),
                model: model.to_string(),
                provider: as_non_empty_str(record.get("provider")).map(|s| s.to_string()),
                usage: Some(usage),
                stream_key: "main".to_string(),
                id: as_non_empty_str(record.get("id")).map(|s| s.to_string()),
            });
            continue;
        }

        if rec_type == "message" {
            let Some(msg) = record.get("message") else {
                continue;
            };
            if msg.get("role").and_then(|v| v.as_str()) != Some("assistant") {
                continue;
            }
            let Some(usage) = extract_pi_usage(msg.get("usage")) else {
                continue;
            };
            let model = as_non_empty_str(msg.get("responseModel"))
                .or_else(|| as_non_empty_str(msg.get("model")));
            let Some(model) = model else {
                continue;
            };
            let msg_ts = msg.get("timestamp").and_then(|v| v.as_f64());
            let timestamp_ms = match msg_ts {
                Some(ts) if ts.is_finite() && ts > 0.0 => ts,
                _ => parse_record_ts(record),
            };
            turns.push(ParsedTurn {
                kind: TurnKind::Assistant,
                timestamp_ms,
                model: model.to_string(),
                provider: as_non_empty_str(msg.get("provider")).map(|s| s.to_string()),
                usage: Some(usage),
                stream_key: "main".to_string(),
                id: as_non_empty_str(record.get("id")).map(|s| s.to_string()),
            });
        }
    }

    if !turns.iter().any(|t| t.kind == TurnKind::Assistant) {
        return None;
    }

    Some(ParsedSession {
        source: SessionSource::Pi,
        session_id,
        file_path: file_path.to_string(),
        project: derive_project_name(cwd.as_deref(), file_path),
        turns,
    })
}

pub fn parse_pi_session_file(file_path: &str) -> Option<ParsedSession> {
    let content = fs::read_to_string(file_path).ok()?;
    parse_pi_session_content(&content, file_path)
}

pub fn parse_codex_session_content(content: &str, file_path: &str) -> Option<ParsedSession> {
    let mut session_id = file_stem_jsonl(file_path);
    let mut cwd: Option<String> = None;
    let mut current_model = "gpt-5".to_string();
    let mut provider = "openai".to_string();
    let mut last_cumulative_total = -1.0_f64;
    let mut turns: Vec<ParsedTurn> = Vec::new();

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(payload) = record.get("payload") else {
            continue;
        };
        let rec_type = record.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let payload_type = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");

        if rec_type == "session_meta" {
            if let Some(sid) = as_non_empty_str(payload.get("session_id")) {
                session_id = sid.to_string();
            } else if let Some(id) = as_non_empty_str(payload.get("id")) {
                session_id = id.to_string();
            }
            if let Some(c) = as_non_empty_str(payload.get("cwd")) {
                cwd = Some(c.to_string());
            }
            if let Some(mp) = as_non_empty_str(payload.get("model_provider")) {
                provider = mp.to_string();
            }
            continue;
        }

        if rec_type == "turn_context" {
            if let Some(m) = as_non_empty_str(payload.get("model")) {
                current_model = m.to_string();
            }
            if cwd.is_none() {
                if let Some(c) = as_non_empty_str(payload.get("cwd")) {
                    cwd = Some(c.to_string());
                }
            }
            continue;
        }

        if rec_type == "event_msg" && payload_type == "context_compacted" {
            turns.push(ParsedTurn {
                kind: TurnKind::Reset,
                timestamp_ms: parse_record_ts(&record),
                model: String::new(),
                provider: None,
                usage: None,
                stream_key: "main".to_string(),
                id: None,
            });
            continue;
        }

        if rec_type != "event_msg" || payload_type != "token_count" {
            continue;
        }
        let Some(info) = payload.get("info").filter(|v| v.is_object()) else {
            continue;
        };
        let Some(last) = info.get("last_token_usage").filter(|v| v.is_object()) else {
            continue;
        };

        let cumulative_total = info
            .get("total_token_usage")
            .map(|tu| as_non_negative(tu.get("total_tokens")))
            .unwrap_or(0.0);
        if cumulative_total > 0.0 && cumulative_total == last_cumulative_total {
            continue;
        }
        if cumulative_total > 0.0 {
            last_cumulative_total = cumulative_total;
        }

        let total_input = as_non_negative(last.get("input_tokens"));
        let cache_read = as_non_negative(last.get("cached_input_tokens"));
        let cache_write = as_non_negative(last.get("cache_write_input_tokens"));
        let uncached_input = (total_input - cache_read - cache_write).max(0.0);
        let output = as_non_negative(last.get("output_tokens"));
        if uncached_input + cache_read + cache_write <= 0.0 {
            continue;
        }

        turns.push(ParsedTurn {
            kind: TurnKind::Assistant,
            timestamp_ms: parse_record_ts(&record),
            model: current_model.clone(),
            provider: Some(provider.clone()),
            stream_key: "main".to_string(),
            id: None,
            usage: Some(TurnUsage {
                input: uncached_input,
                output,
                cache_read,
                cache_write,
                cache_write_1h: 0.0,
                reported_cost: None,
            }),
        });
    }

    if !turns.iter().any(|t| t.kind == TurnKind::Assistant) {
        return None;
    }

    Some(ParsedSession {
        source: SessionSource::Codex,
        session_id,
        file_path: file_path.to_string(),
        project: derive_project_name(cwd.as_deref(), file_path),
        turns,
    })
}

pub fn parse_codex_session_file(file_path: &str) -> Option<ParsedSession> {
    let content = fs::read_to_string(file_path).ok()?;
    parse_codex_session_content(&content, file_path)
}

pub fn detect_source_from_path(file_path: &str) -> SessionSource {
    let normalized = file_path.replace('\\', "/").to_ascii_lowercase();
    if normalized.contains("/.pi/") || normalized.contains("/pi-agent/") {
        return SessionSource::Pi;
    }
    if normalized.contains("/.codex/") || normalized.contains("/rollout-") {
        return SessionSource::Codex;
    }
    SessionSource::ClaudeCode
}

fn file_mtime_ms(path: &Path) -> Option<f64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_secs_f64() * 1000.0)
}

fn collect_jsonl_files(
    dir: &Path,
    source: SessionSource,
    since_ms: Option<f64>,
    out: &mut Vec<DiscoveredFile>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            collect_jsonl_files(&path, source, since_ms, out);
        } else if file_type.is_file() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !name_str.ends_with(".jsonl") {
                continue;
            }
            let Some(mtime_ms) = file_mtime_ms(&path) else {
                continue;
            };
            if let Some(min_ms) = since_ms {
                if mtime_ms < min_ms {
                    continue;
                }
            }
            out.push(DiscoveredFile {
                file_path: path.to_string_lossy().to_string(),
                source,
                mtime_ms,
            });
        }
    }
}

fn resolve_home_dir(override_home: Option<&Path>) -> Option<PathBuf> {
    if let Some(h) = override_home {
        return Some(h.to_path_buf());
    }
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn discover_session_files(
    source_filter: &str,
    paths: &[String],
    since_ms: Option<f64>,
    home_dir: Option<&Path>,
) -> Vec<DiscoveredFile> {
    let mut files: Vec<DiscoveredFile> = Vec::new();
    let explicit_source = match source_filter {
        "claude-code" => Some(SessionSource::ClaudeCode),
        "pi" => Some(SessionSource::Pi),
        "codex" => Some(SessionSource::Codex),
        _ => None,
    };

    if !paths.is_empty() {
        for raw_path in paths {
            let path = Path::new(raw_path);
            let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
            if !target.exists() {
                continue;
            }
            let target_str = target.to_string_lossy().to_string();
            let inferred = explicit_source.unwrap_or_else(|| detect_source_from_path(&target_str));
            if target.is_dir() {
                collect_jsonl_files(&target, inferred, since_ms, &mut files);
            } else if target.is_file() && target_str.ends_with(".jsonl") {
                if let Some(mtime_ms) = file_mtime_ms(&target) {
                    if since_ms.map(|s| mtime_ms >= s).unwrap_or(true) {
                        files.push(DiscoveredFile {
                            file_path: target_str,
                            source: inferred,
                            mtime_ms,
                        });
                    }
                }
            }
        }
    } else if let Some(home) = resolve_home_dir(home_dir) {
        if source_filter == "all" || source_filter == "claude-code" {
            let claude_dir = match env::var_os("CLAUDE_CONFIG_DIR") {
                Some(v) if !v.is_empty() => PathBuf::from(v).join("projects"),
                _ => home.join(".claude").join("projects"),
            };
            collect_jsonl_files(&claude_dir, SessionSource::ClaudeCode, since_ms, &mut files);
        }
        if source_filter == "all" || source_filter == "pi" {
            let pi_dir = match env::var_os("PI_CODING_AGENT_DIR") {
                Some(v) if !v.is_empty() => PathBuf::from(v).join("sessions"),
                _ => home.join(".pi").join("agent").join("sessions"),
            };
            collect_jsonl_files(&pi_dir, SessionSource::Pi, since_ms, &mut files);
        }
        if source_filter == "all" || source_filter == "codex" {
            let codex_dir = match env::var_os("CODEX_HOME") {
                Some(v) if !v.is_empty() => PathBuf::from(v).join("sessions"),
                _ => home.join(".codex").join("sessions"),
            };
            collect_jsonl_files(&codex_dir, SessionSource::Codex, since_ms, &mut files);
        }
    }

    files.sort_by(|a, b| b.mtime_ms.total_cmp(&a.mtime_ms));
    files
}

pub fn parse_discovered_file(file: &DiscoveredFile) -> Option<ParsedSession> {
    match file.source {
        SessionSource::Pi => parse_pi_session_file(&file.file_path)
            .or_else(|| parse_claude_session_file(&file.file_path))
            .or_else(|| parse_codex_session_file(&file.file_path)),
        SessionSource::Codex => parse_codex_session_file(&file.file_path)
            .or_else(|| parse_claude_session_file(&file.file_path))
            .or_else(|| parse_pi_session_file(&file.file_path)),
        SessionSource::ClaudeCode => parse_claude_session_file(&file.file_path)
            .or_else(|| parse_pi_session_file(&file.file_path))
            .or_else(|| parse_codex_session_file(&file.file_path)),
    }
}
