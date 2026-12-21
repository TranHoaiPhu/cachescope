from __future__ import annotations

import json
import sys
from typing import Any

from .analyzer import LONG_TTL_MS, SHORT_TTL_MS, analyze_sessions
from .format import format_duration, format_percent, format_report, format_tokens, format_usd
from .parsers import discover_session_files, parse_discovered_file
from .types import AuditReport, ParsedSession

_SUPPORTED_PROTOCOL_VERSIONS = (
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
)
_DEFAULT_PROTOCOL_VERSION = "2025-06-18"
_SERVER_INFO = {"name": "cachescope", "version": "0.2.0"}
_READ_ONLY_ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}

_TOOLS = [
    {
        "name": "audit_prompt_cache",
        "description": (
            "Audit local Claude Code, Pi, and Codex CLI session transcripts for prompt cache hit rate, "
            "dollar waste by root cause (ttl_expired, prefix_mutation, uncached_tail, model_switch), "
            "and 5m vs 1h TTL break-even ROI."
        ),
        "annotations": _READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "enum": ["all", "claude-code", "pi", "codex"],
                    "description": "Session source to scan (default: all)",
                },
                "since": {
                    "type": "string",
                    "description": "Only scan files modified since relative duration (e.g. 24h, 7d, 30d) or ISO date",
                },
                "project": {
                    "type": "string",
                    "description": "Filter sessions by project name substring",
                },
                "top": {
                    "type": "number",
                    "description": "Max top projects and misses to return (default: 5)",
                },
                "ttl": {
                    "type": "string",
                    "enum": ["5m", "1h"],
                    "description": "Default assumed cache TTL (default: 5m)",
                },
                "paths": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional explicit session file or directory paths",
                },
            },
        },
    },
    {
        "name": "diagnose_cache_misses",
        "description": (
            "Return the largest individual prompt cache misses across Claude Code, Pi, and Codex sessions "
            "along with concrete remediation recommendations."
        ),
        "annotations": _READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "enum": ["all", "claude-code", "pi", "codex"],
                    "description": "Session source to scan (default: all)",
                },
                "since": {"type": "string", "description": "Time window (e.g. 24h, 7d, 30d)"},
                "project": {"type": "string", "description": "Filter by project substring"},
                "limit": {"type": "number", "description": "Number of largest misses to return (default: 10)"},
            },
        },
    },
]


def _parse_source(raw: Any) -> str:
    return raw if raw in ("claude-code", "pi", "codex", "all") else "all"


def _load_sessions(args: dict[str, Any], parse_since_fn: Any) -> tuple[list[ParsedSession], int]:
    since_raw = args.get("since")
    since_ms = parse_since_fn(since_raw) if isinstance(since_raw, str) and since_raw.strip() else None
    raw_paths = args.get("paths")
    paths = [p for p in raw_paths if isinstance(p, str)] if isinstance(raw_paths, list) else None
    discovered = discover_session_files(source=_parse_source(args.get("source")), since_ms=since_ms, paths=paths)

    proj_raw = args.get("project")
    project_filter = proj_raw.lower() if isinstance(proj_raw, str) and proj_raw.strip() else None
    sessions: list[ParsedSession] = []
    for f in discovered:
        parsed = parse_discovered_file(f)
        if parsed is None:
            continue
        if project_filter and project_filter not in parsed.project.lower():
            continue
        sessions.append(parsed)
    return sessions, len(discovered)


def _build_recommendations(report: AuditReport) -> list[str]:
    recs: list[str] = []
    sim = report.ttl_simulation
    if sim.savings_1h_vs_5m > 0.05:
        recs.append(
            f"Switch Claude sessions to 1h cache TTL (e.g. PI_CACHE_RETENTION=long): projected savings "
            f"~{format_usd(sim.savings_1h_vs_5m)} across {sim.avoidable_misses} pauses in the 5m..1h window."
        )
    if report.causes["uncached_tail"].cost > 0.05:
        c = report.causes["uncached_tail"]
        recs.append(
            f"Uncached tail cost {format_usd(c.cost)} ({c.count} turns): check whether a proxy/gateway strips "
            "cache_control blocks on recent messages or if message-level cache breakpoints are disabled."
        )
    if report.causes["prefix_mutation"].cost > 0.05:
        c = report.causes["prefix_mutation"]
        recs.append(
            f"In-TTL prefix mutations cost {format_usd(c.cost)} ({c.count} turns): avoid dynamic timestamps "
            "in system prompts, frequent mid-session MCP tool changes, or rewriting earlier turns."
        )
    if report.causes["model_switch"].cost > 0.05:
        c = report.causes["model_switch"]
        recs.append(
            f"Mid-session model switches cost {format_usd(c.cost)} ({c.count} turns): start a fresh session "
            "or compact before switching models on large contexts."
        )
    if not recs:
        recs.append("Prompt cache health looks strong; no major waste patterns detected in this window.")
    return recs


def handle_mcp_request(request: dict[str, Any]) -> dict[str, Any] | None:
    if "id" not in request:
        return None
    req_id = request.get("id")
    method = request.get("method")
    params = request.get("params") if isinstance(request.get("params"), dict) else {}

    if method == "initialize":
        requested = params.get("protocolVersion")
        negotiated = requested if isinstance(requested, str) and requested in _SUPPORTED_PROTOCOL_VERSIONS else _DEFAULT_PROTOCOL_VERSION
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {}},
                "serverInfo": _SERVER_INFO,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": _TOOLS}}

    if method == "tools/call":
        from .cli import parse_since

        tool_name = params.get("name") if isinstance(params.get("name"), str) else ""
        tool_args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            if tool_name == "audit_prompt_cache":
                sessions, scanned = _load_sessions(tool_args, parse_since)
                top_raw = tool_args.get("top")
                top_limit = int(top_raw) if isinstance(top_raw, (int, float)) and not isinstance(top_raw, bool) and top_raw >= 1 else 5
                default_ttl_ms = LONG_TTL_MS if tool_args.get("ttl") == "1h" else SHORT_TTL_MS
                report = analyze_sessions(sessions, top_limit=top_limit, default_ttl_ms=default_ttl_ms, scanned_files=scanned)
                recs = _build_recommendations(report)
                text = f"{format_report(report, color=False, top_limit=top_limit)}\n\nRecommendations:\n" + "\n".join(f"- {r}" for r in recs)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"content": [{"type": "text", "text": text}], "structuredContent": report.to_dict()},
                }

            if tool_name == "diagnose_cache_misses":
                sessions, scanned = _load_sessions(tool_args, parse_since)
                lim_raw = tool_args.get("limit")
                limit = int(lim_raw) if isinstance(lim_raw, (int, float)) and not isinstance(lim_raw, bool) and lim_raw >= 1 else 10
                report = analyze_sessions(sessions, top_limit=limit, scanned_files=scanned)
                recs = _build_recommendations(report)
                lines = [
                    f"Hit rate: {format_percent(report.overall_hit_rate)} | Waste: {format_usd(report.total_wasted_cost)} "
                    f"({report.total_miss_count} misses across {report.sessions_analyzed} sessions)",
                    "",
                    *[
                        f"{i + 1}. [{m.source}] {m.project} | {m.cause} | {format_tokens(m.missed_tokens)} tok "
                        f"({format_usd(m.wasted_cost)}) | idle {format_duration(m.idle_ms)} | {m.model}"
                        for i, m in enumerate(report.recent_misses)
                    ],
                    "",
                    "Recommendations:",
                    *[f"- {r}" for r in recs],
                ]
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": "\n".join(lines)}],
                        "structuredContent": {
                            "misses": [m.to_dict() for m in report.recent_misses],
                            "causes": {k: v.to_dict() for k, v in report.causes.items()},
                            "ttlSimulation": report.ttl_simulation.to_dict(),
                            "recommendations": recs,
                        },
                    },
                }

            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown tool: {tool_name}"}}
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"isError": True, "content": [{"type": "text", "text": str(exc)}]},
            }

    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def start_mcp_server() -> None:
    for line in sys.stdin:
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            request = json.loads(trimmed)
        except json.JSONDecodeError:
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}) + "\n")
            sys.stdout.flush()
            continue
        if not isinstance(request, dict):
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}) + "\n")
            sys.stdout.flush()
            continue
        response = handle_mcp_request(request)
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()
