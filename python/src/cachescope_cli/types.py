from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

SessionSource = Literal["claude-code", "pi", "codex"]
CacheMissCause = Literal["ttl_expired", "model_switch", "prefix_mutation", "uncached_tail"]
TtlTier = Literal["5m", "1h"]


@dataclass
class ModelPricing:
    input: float
    output: float
    cache_read: float
    cache_write_5m: float
    cache_write_1h: float


@dataclass
class ReportedCost:
    input: float
    output: float
    cache_read: float
    cache_write: float
    total: float


@dataclass
class TurnUsage:
    input: float
    output: float
    cache_read: float
    cache_write: float
    cache_write_1h: float = 0.0
    reported_cost: ReportedCost | None = None


@dataclass
class ParsedTurn:
    kind: Literal["assistant", "cache_warm", "reset"]
    timestamp_ms: float
    model: str
    stream_key: str
    provider: str | None = None
    usage: TurnUsage | None = None
    id: str | None = None


@dataclass
class ParsedSession:
    source: SessionSource
    session_id: str
    file_path: str
    project: str
    turns: list[ParsedTurn] = field(default_factory=list)


@dataclass
class CauseStats:
    count: int = 0
    tokens: float = 0.0
    cost: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {"count": self.count, "tokens": self.tokens, "cost": self.cost}


@dataclass
class CacheMissEvent:
    session_id: str
    source: SessionSource
    project: str
    timestamp_ms: float
    model: str
    previous_model: str
    cause: CacheMissCause
    missed_tokens: float
    wasted_cost: float
    idle_ms: float
    prompt_tokens: float
    cache_read_tokens: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "sessionId": self.session_id,
            "source": self.source,
            "project": self.project,
            "timestampMs": self.timestamp_ms,
            "model": self.model,
            "previousModel": self.previous_model,
            "cause": self.cause,
            "missedTokens": self.missed_tokens,
            "wastedCost": self.wasted_cost,
            "idleMs": self.idle_ms,
            "promptTokens": self.prompt_tokens,
            "cacheReadTokens": self.cache_read_tokens,
        }


@dataclass
class TtlSimulation:
    observed_prompt_cost: float = 0.0
    simulated_5m_cost: float = 0.0
    simulated_1h_cost: float = 0.0
    savings_1h_vs_5m: float = 0.0
    avoidable_misses: int = 0
    avoidable_missed_tokens: float = 0.0
    recommended_ttl: TtlTier = "5m"

    def to_dict(self) -> dict[str, Any]:
        return {
            "observedPromptCost": self.observed_prompt_cost,
            "simulated5mCost": self.simulated_5m_cost,
            "simulated1hCost": self.simulated_1h_cost,
            "savings1hVs5m": self.savings_1h_vs_5m,
            "avoidableMisses": self.avoidable_misses,
            "avoidableMissedTokens": self.avoidable_missed_tokens,
            "recommendedTtl": self.recommended_ttl,
        }


@dataclass
class ModelSummary:
    model: str
    turns: int = 0
    prompt_tokens: float = 0.0
    cache_read_tokens: float = 0.0
    cache_write_tokens: float = 0.0
    hit_rate: float = 0.0
    miss_count: int = 0
    missed_tokens: float = 0.0
    wasted_cost: float = 0.0
    saved_cost: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "model": self.model,
            "turns": self.turns,
            "promptTokens": self.prompt_tokens,
            "cacheReadTokens": self.cache_read_tokens,
            "cacheWriteTokens": self.cache_write_tokens,
            "hitRate": self.hit_rate,
            "missCount": self.miss_count,
            "missedTokens": self.missed_tokens,
            "wastedCost": self.wasted_cost,
            "savedCost": self.saved_cost,
        }


@dataclass
class ProjectSummary:
    project: str
    sessions: int = 0
    turns: int = 0
    hit_rate: float = 0.0
    miss_count: int = 0
    missed_tokens: float = 0.0
    wasted_cost: float = 0.0
    saved_cost: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "project": self.project,
            "sessions": self.sessions,
            "turns": self.turns,
            "hitRate": self.hit_rate,
            "missCount": self.miss_count,
            "missedTokens": self.missed_tokens,
            "wastedCost": self.wasted_cost,
            "savedCost": self.saved_cost,
        }


@dataclass
class SessionSummary:
    session_id: str
    source: SessionSource
    project: str
    file_path: str
    started_at_ms: float
    turns: int
    prompt_tokens: float
    cache_read_tokens: float
    hit_rate: float
    miss_count: int
    missed_tokens: float
    wasted_cost: float
    saved_cost: float
    causes: dict[str, CauseStats]

    def to_dict(self) -> dict[str, Any]:
        return {
            "sessionId": self.session_id,
            "source": self.source,
            "project": self.project,
            "filePath": self.file_path,
            "startedAtMs": self.started_at_ms,
            "turns": self.turns,
            "promptTokens": self.prompt_tokens,
            "cacheReadTokens": self.cache_read_tokens,
            "hitRate": self.hit_rate,
            "missCount": self.miss_count,
            "missedTokens": self.missed_tokens,
            "wastedCost": self.wasted_cost,
            "savedCost": self.saved_cost,
            "causes": {k: v.to_dict() for k, v in self.causes.items()},
        }


@dataclass
class AuditReport:
    scanned_files: int
    sessions_analyzed: int
    turns_analyzed: int
    total_prompt_tokens: float
    total_cache_read_tokens: float
    total_cache_write_tokens: float
    overall_hit_rate: float
    total_miss_count: int
    total_missed_tokens: float
    total_wasted_cost: float
    total_saved_cost: float
    causes: dict[str, CauseStats]
    ttl_simulation: TtlSimulation
    by_model: list[ModelSummary]
    by_project: list[ProjectSummary]
    top_sessions: list[SessionSummary]
    recent_misses: list[CacheMissEvent]

    def to_dict(self) -> dict[str, Any]:
        return {
            "scannedFiles": self.scanned_files,
            "sessionsAnalyzed": self.sessions_analyzed,
            "turnsAnalyzed": self.turns_analyzed,
            "totalPromptTokens": self.total_prompt_tokens,
            "totalCacheReadTokens": self.total_cache_read_tokens,
            "totalCacheWriteTokens": self.total_cache_write_tokens,
            "overallHitRate": self.overall_hit_rate,
            "totalMissCount": self.total_miss_count,
            "totalMissedTokens": self.total_missed_tokens,
            "totalWastedCost": self.total_wasted_cost,
            "totalSavedCost": self.total_saved_cost,
            "causes": {k: v.to_dict() for k, v in self.causes.items()},
            "ttlSimulation": self.ttl_simulation.to_dict(),
            "byModel": [m.to_dict() for m in self.by_model],
            "byProject": [p.to_dict() for p in self.by_project],
            "topSessions": [s.to_dict() for s in self.top_sessions],
            "recentMisses": [m.to_dict() for m in self.recent_misses],
        }


def report_to_dict(report: AuditReport) -> dict[str, Any]:
    return report.to_dict()
