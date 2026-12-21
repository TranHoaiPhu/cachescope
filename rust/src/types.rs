use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionSource {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "pi")]
    Pi,
    #[serde(rename = "codex")]
    Codex,
}

impl SessionSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionSource::ClaudeCode => "claude-code",
            SessionSource::Pi => "pi",
            SessionSource::Codex => "codex",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum CacheMissCause {
    #[serde(rename = "ttl_expired")]
    TtlExpired,
    #[serde(rename = "prefix_mutation")]
    PrefixMutation,
    #[serde(rename = "uncached_tail")]
    UncachedTail,
    #[serde(rename = "model_switch")]
    ModelSwitch,
}

impl CacheMissCause {
    pub fn as_str(&self) -> &'static str {
        match self {
            CacheMissCause::TtlExpired => "ttl_expired",
            CacheMissCause::PrefixMutation => "prefix_mutation",
            CacheMissCause::UncachedTail => "uncached_tail",
            CacheMissCause::ModelSwitch => "model_switch",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TtlTier {
    #[serde(rename = "5m")]
    FiveMin,
    #[serde(rename = "1h")]
    OneHour,
}

#[derive(Debug, Clone, Copy)]
pub struct ModelPricing {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct ReportedCost {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub total: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct TurnUsage {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub cache_write_1h: f64,
    pub reported_cost: Option<ReportedCost>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnKind {
    Assistant,
    CacheWarm,
    Reset,
}

#[derive(Debug, Clone)]
pub struct ParsedTurn {
    pub kind: TurnKind,
    pub timestamp_ms: f64,
    pub model: String,
    pub provider: Option<String>,
    pub usage: Option<TurnUsage>,
    pub stream_key: String,
    pub id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedSession {
    pub source: SessionSource,
    pub session_id: String,
    pub file_path: String,
    pub project: String,
    pub turns: Vec<ParsedTurn>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CauseStats {
    pub count: usize,
    pub tokens: f64,
    pub cost: f64,
}

pub fn empty_causes() -> BTreeMap<String, CauseStats> {
    let mut map = BTreeMap::new();
    map.insert("ttl_expired".to_string(), CauseStats::default());
    map.insert("prefix_mutation".to_string(), CauseStats::default());
    map.insert("uncached_tail".to_string(), CauseStats::default());
    map.insert("model_switch".to_string(), CauseStats::default());
    map
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheMissEvent {
    pub session_id: String,
    pub source: SessionSource,
    pub project: String,
    pub timestamp_ms: f64,
    pub model: String,
    pub previous_model: String,
    pub cause: CacheMissCause,
    pub missed_tokens: f64,
    pub wasted_cost: f64,
    pub idle_ms: f64,
    pub prompt_tokens: f64,
    pub cache_read_tokens: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtlSimulation {
    pub observed_prompt_cost: f64,
    pub simulated5m_cost: f64,
    pub simulated1h_cost: f64,
    pub savings1h_vs5m: f64,
    pub avoidable_misses: usize,
    pub avoidable_missed_tokens: f64,
    pub recommended_ttl: TtlTier,
}

impl Default for TtlSimulation {
    fn default() -> Self {
        Self {
            observed_prompt_cost: 0.0,
            simulated5m_cost: 0.0,
            simulated1h_cost: 0.0,
            savings1h_vs5m: 0.0,
            avoidable_misses: 0,
            avoidable_missed_tokens: 0.0,
            recommended_ttl: TtlTier::FiveMin,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSummary {
    pub model: String,
    pub turns: usize,
    pub prompt_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
    pub hit_rate: f64,
    pub miss_count: usize,
    pub missed_tokens: f64,
    pub wasted_cost: f64,
    pub saved_cost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub project: String,
    pub sessions: usize,
    pub turns: usize,
    pub hit_rate: f64,
    pub miss_count: usize,
    pub missed_tokens: f64,
    pub wasted_cost: f64,
    pub saved_cost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub source: SessionSource,
    pub project: String,
    pub file_path: String,
    pub started_at_ms: f64,
    pub turns: usize,
    pub prompt_tokens: f64,
    pub cache_read_tokens: f64,
    pub hit_rate: f64,
    pub miss_count: usize,
    pub missed_tokens: f64,
    pub wasted_cost: f64,
    pub saved_cost: f64,
    pub causes: BTreeMap<String, CauseStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditReport {
    pub scanned_files: usize,
    pub sessions_analyzed: usize,
    pub turns_analyzed: usize,
    pub total_prompt_tokens: f64,
    pub total_cache_read_tokens: f64,
    pub total_cache_write_tokens: f64,
    pub overall_hit_rate: f64,
    pub total_miss_count: usize,
    pub total_missed_tokens: f64,
    pub total_wasted_cost: f64,
    pub total_saved_cost: f64,
    pub causes: BTreeMap<String, CauseStats>,
    pub ttl_simulation: TtlSimulation,
    pub by_model: Vec<ModelSummary>,
    pub by_project: Vec<ProjectSummary>,
    pub top_sessions: Vec<SessionSummary>,
    pub recent_misses: Vec<CacheMissEvent>,
}

#[derive(Debug, Clone, Copy)]
pub struct AuditOptions {
    pub noise_floor_tokens: f64,
    pub default_ttl_ms: f64,
    pub top_limit: usize,
}

impl Default for AuditOptions {
    fn default() -> Self {
        Self {
            noise_floor_tokens: 1024.0,
            default_ttl_ms: (5 * 60 * 1000) as f64,
            top_limit: 10,
        }
    }
}
