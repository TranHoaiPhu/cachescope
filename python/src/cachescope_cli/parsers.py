from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .types import ParsedSession, ParsedTurn, ReportedCost, SessionSource, TurnUsage


@dataclass
class DiscoveredFile:
    file_path: str
    source: SessionSource
    mtime_ms: float


def _as_non_negative(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if not math.isfinite(value) or value <= 0:
        return 0.0
    return float(value)


def parse_timestamp_ms(raw: Any) -> float:
    if not isinstance(raw, str) or not raw.strip():
        return 0.0
    text = raw.strip()
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def _derive_project_name(cwd: str | None, file_path: str) -> str:
    if cwd and cwd.strip():
        cleaned = re.sub(r"[\\/]+$", "", cwd)
        parts = re.split(r"[\\/]", cleaned)
        leaf = parts[-1] if parts else ""
        if leaf:
            return leaf
    parent = os.path.basename(os.path.dirname(file_path))
    return parent or "unknown"


def _stem(file_path: str) -> str:
    base = os.path.basename(file_path)
    return base[:-6] if base.endswith(".jsonl") else base


def parse_claude_session_content(content: str, file_path: str) -> ParsedSession | None:
    session_id = _stem(file_path)
    cwd: str | None = None
    turns: list[ParsedTurn] = []
    message_index_by_key: dict[str, int] = {}

    for line in content.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            record = json.loads(trimmed)
        except json.JSONDecodeError:
            continue
        if not isinstance(record, dict):
            continue

        rec_session_id = record.get("sessionId")
        if isinstance(rec_session_id, str) and rec_session_id:
            session_id = rec_session_id
        rec_cwd = record.get("cwd")
        if not cwd and isinstance(rec_cwd, str) and rec_cwd:
            cwd = rec_cwd

        is_sidechain = bool(record.get("isSidechain"))
        agent_id = record.get("agentId")
        stream_key = f"sidechain:{agent_id if isinstance(agent_id, str) else 'sub'}" if is_sidechain else "main"

        rec_type = record.get("type")
        subtype = record.get("subtype")
        if rec_type == "system" and subtype in ("compact_boundary", "microcompact_boundary"):
            turns.append(
                ParsedTurn(
                    kind="reset",
                    timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
                    model="",
                    stream_key=stream_key,
                )
            )
            continue

        if rec_type != "assistant":
            continue
        message = record.get("message")
        if not isinstance(message, dict):
            continue
        usage = message.get("usage")
        if not isinstance(usage, dict):
            continue
        model = message.get("model")
        if not isinstance(model, str) or not model or model == "<synthetic>":
            continue

        inp = _as_non_negative(usage.get("input_tokens"))
        out = _as_non_negative(usage.get("output_tokens"))
        cache_read = _as_non_negative(usage.get("cache_read_input_tokens"))
        cache_write = _as_non_negative(usage.get("cache_creation_input_tokens"))
        cc = usage.get("cache_creation")
        cache_write_1h = _as_non_negative(cc.get("ephemeral_1h_input_tokens")) if isinstance(cc, dict) else 0.0
        if inp + cache_read + cache_write <= 0:
            continue

        msg_id = message.get("id")
        rec_uuid = record.get("uuid")
        turn_id = msg_id if isinstance(msg_id, str) else (rec_uuid if isinstance(rec_uuid, str) else None)
        turn = ParsedTurn(
            kind="assistant",
            timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
            model=model,
            provider="anthropic",
            stream_key=stream_key,
            id=turn_id,
            usage=TurnUsage(
                input=inp,
                output=out,
                cache_read=cache_read,
                cache_write=cache_write,
                cache_write_1h=cache_write_1h,
            ),
        )

        if isinstance(msg_id, str) and msg_id:
            dedupe_key = f"{stream_key}::{msg_id}"
            existing_idx = message_index_by_key.get(dedupe_key)
            if existing_idx is not None:
                prev_u = turns[existing_idx].usage
                prev_score = (prev_u.input + prev_u.cache_read + prev_u.cache_write + prev_u.output) if prev_u else 0.0
                next_score = inp + cache_read + cache_write + out
                if next_score >= prev_score:
                    turns[existing_idx] = turn
                continue
            message_index_by_key[dedupe_key] = len(turns)

        turns.append(turn)

    if not any(t.kind == "assistant" for t in turns):
        return None

    return ParsedSession(
        source="claude-code",
        session_id=session_id,
        file_path=file_path,
        project=_derive_project_name(cwd, file_path),
        turns=turns,
    )


def parse_claude_session_file(file_path: str) -> ParsedSession | None:
    return parse_claude_session_content(Path(file_path).read_text(encoding="utf-8", errors="replace"), file_path)


def _extract_pi_usage(raw: Any) -> TurnUsage | None:
    if not isinstance(raw, dict):
        return None
    inp = _as_non_negative(raw.get("input"))
    out = _as_non_negative(raw.get("output"))
    cache_read = _as_non_negative(raw.get("cacheRead"))
    cache_write = _as_non_negative(raw.get("cacheWrite"))
    cache_write_1h = _as_non_negative(raw.get("cacheWrite1h"))
    if inp + cache_read + cache_write <= 0:
        return None

    cost = raw.get("cost")
    reported_cost: ReportedCost | None = None
    if isinstance(cost, dict):
        c_in = _as_non_negative(cost.get("input"))
        c_out = _as_non_negative(cost.get("output"))
        c_read = _as_non_negative(cost.get("cacheRead"))
        c_write = _as_non_negative(cost.get("cacheWrite"))
        c_total = _as_non_negative(cost.get("total"))
        if c_in > 0 or c_read > 0 or c_write > 0 or c_total > 0:
            reported_cost = ReportedCost(
                input=c_in,
                output=c_out,
                cache_read=c_read,
                cache_write=c_write,
                total=c_total,
            )

    return TurnUsage(
        input=inp,
        output=out,
        cache_read=cache_read,
        cache_write=cache_write,
        cache_write_1h=cache_write_1h,
        reported_cost=reported_cost,
    )


def parse_pi_session_content(content: str, file_path: str) -> ParsedSession | None:
    session_id = _stem(file_path)
    cwd: str | None = None
    entries: list[dict[str, Any]] = []
    by_id: dict[str, dict[str, Any]] = {}
    last_leaf_id: str | None = None

    for line in content.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            record = json.loads(trimmed)
        except json.JSONDecodeError:
            continue
        if not isinstance(record, dict):
            continue

        if record.get("type") == "session":
            rid = record.get("id")
            if isinstance(rid, str) and rid:
                session_id = rid
            rcwd = record.get("cwd")
            if isinstance(rcwd, str) and rcwd:
                cwd = rcwd
            continue

        entries.append(record)
        rid = record.get("id")
        if isinstance(rid, str) and rid:
            by_id[rid] = record
            last_leaf_id = rid

    if last_leaf_id and by_id:
        branch: list[dict[str, Any]] = []
        seen: set[str] = set()
        current: dict[str, Any] | None = by_id.get(last_leaf_id)
        while current is not None:
            cid = current.get("id")
            if isinstance(cid, str) and cid:
                if cid in seen:
                    break
                seen.add(cid)
            branch.append(current)
            parent_id = current.get("parentId")
            current = by_id.get(parent_id) if isinstance(parent_id, str) and parent_id else None
        branch.reverse()
        ordered = branch
    else:
        ordered = entries

    turns: list[ParsedTurn] = []
    for record in ordered:
        rec_type = record.get("type")
        if rec_type in ("compaction", "branch_summary"):
            turns.append(
                ParsedTurn(
                    kind="reset",
                    timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
                    model="",
                    stream_key="main",
                )
            )
            continue

        if rec_type == "usage" and record.get("kind") == "cache_warm":
            usage = _extract_pi_usage(record.get("usage"))
            model = record.get("model")
            if not usage or not isinstance(model, str) or not model:
                continue
            provider = record.get("provider")
            rid = record.get("id")
            turns.append(
                ParsedTurn(
                    kind="cache_warm",
                    timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
                    model=model,
                    provider=provider if isinstance(provider, str) else None,
                    usage=usage,
                    stream_key="main",
                    id=rid if isinstance(rid, str) else None,
                )
            )
            continue

        if rec_type == "message":
            msg = record.get("message")
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            usage = _extract_pi_usage(msg.get("usage"))
            resp_model = msg.get("responseModel")
            model = resp_model if isinstance(resp_model, str) and resp_model else msg.get("model")
            if not usage or not isinstance(model, str) or not model:
                continue

            msg_ts = msg.get("timestamp")
            if isinstance(msg_ts, (int, float)) and not isinstance(msg_ts, bool) and math.isfinite(msg_ts) and msg_ts > 0:
                timestamp_ms = float(msg_ts)
            else:
                timestamp_ms = parse_timestamp_ms(record.get("timestamp"))

            provider = msg.get("provider")
            rid = record.get("id")
            turns.append(
                ParsedTurn(
                    kind="assistant",
                    timestamp_ms=timestamp_ms,
                    model=model,
                    provider=provider if isinstance(provider, str) else None,
                    usage=usage,
                    stream_key="main",
                    id=rid if isinstance(rid, str) else None,
                )
            )

    if not any(t.kind == "assistant" for t in turns):
        return None

    return ParsedSession(
        source="pi",
        session_id=session_id,
        file_path=file_path,
        project=_derive_project_name(cwd, file_path),
        turns=turns,
    )


def parse_pi_session_file(file_path: str) -> ParsedSession | None:
    return parse_pi_session_content(Path(file_path).read_text(encoding="utf-8", errors="replace"), file_path)


def parse_codex_session_content(content: str, file_path: str) -> ParsedSession | None:
    session_id = _stem(file_path)
    cwd: str | None = None
    current_model = "gpt-5"
    provider = "openai"
    last_cumulative_total = -1.0
    turns: list[ParsedTurn] = []

    for line in content.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            record = json.loads(trimmed)
        except json.JSONDecodeError:
            continue
        if not isinstance(record, dict):
            continue
        payload = record.get("payload")
        if not isinstance(payload, dict):
            continue

        rec_type = record.get("type")
        if rec_type == "session_meta":
            sid = payload.get("session_id")
            pid = payload.get("id")
            if isinstance(sid, str) and sid:
                session_id = sid
            elif isinstance(pid, str) and pid:
                session_id = pid
            pcwd = payload.get("cwd")
            if isinstance(pcwd, str) and pcwd:
                cwd = pcwd
            pprov = payload.get("model_provider")
            if isinstance(pprov, str) and pprov:
                provider = pprov
            continue

        if rec_type == "turn_context":
            pmodel = payload.get("model")
            if isinstance(pmodel, str) and pmodel:
                current_model = pmodel
            pcwd = payload.get("cwd")
            if not cwd and isinstance(pcwd, str) and pcwd:
                cwd = pcwd
            continue

        ptype = payload.get("type")
        if rec_type == "event_msg" and ptype == "context_compacted":
            turns.append(
                ParsedTurn(
                    kind="reset",
                    timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
                    model="",
                    stream_key="main",
                )
            )
            continue

        if rec_type != "event_msg" or ptype != "token_count":
            continue
        info = payload.get("info")
        if not isinstance(info, dict):
            continue
        last = info.get("last_token_usage")
        if not isinstance(last, dict):
            continue

        total_info = info.get("total_token_usage")
        cumulative_total = _as_non_negative(total_info.get("total_tokens")) if isinstance(total_info, dict) else 0.0
        if cumulative_total > 0 and cumulative_total == last_cumulative_total:
            continue
        if cumulative_total > 0:
            last_cumulative_total = cumulative_total

        total_input = _as_non_negative(last.get("input_tokens"))
        cache_read = _as_non_negative(last.get("cached_input_tokens"))
        cache_write = _as_non_negative(last.get("cache_write_input_tokens"))
        uncached_input = max(0.0, total_input - cache_read - cache_write)
        out = _as_non_negative(last.get("output_tokens"))
        if uncached_input + cache_read + cache_write <= 0:
            continue

        turns.append(
            ParsedTurn(
                kind="assistant",
                timestamp_ms=parse_timestamp_ms(record.get("timestamp")),
                model=current_model,
                provider=provider,
                stream_key="main",
                usage=TurnUsage(
                    input=uncached_input,
                    output=out,
                    cache_read=cache_read,
                    cache_write=cache_write,
                    cache_write_1h=0.0,
                ),
            )
        )

    if not any(t.kind == "assistant" for t in turns):
        return None

    return ParsedSession(
        source="codex",
        session_id=session_id,
        file_path=file_path,
        project=_derive_project_name(cwd, file_path),
        turns=turns,
    )


def parse_codex_session_file(file_path: str) -> ParsedSession | None:
    return parse_codex_session_content(Path(file_path).read_text(encoding="utf-8", errors="replace"), file_path)


def _collect_jsonl_files(
    directory: str,
    source: SessionSource,
    since_ms: float | None,
    out: list[DiscoveredFile],
) -> None:
    if not os.path.isdir(directory):
        return
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                _collect_jsonl_files(entry.path, source, since_ms, out)
            elif entry.is_file(follow_symlinks=False) and entry.name.endswith(".jsonl"):
                mtime_ms = entry.stat().st_mtime * 1000.0
                if since_ms is not None and mtime_ms < since_ms:
                    continue
                out.append(DiscoveredFile(file_path=entry.path, source=source, mtime_ms=mtime_ms))
        except OSError:
            continue


def detect_source_from_path(file_path: str) -> SessionSource:
    normalized = file_path.replace("\\", "/").lower()
    if "/.pi/" in normalized or "/pi-agent/" in normalized:
        return "pi"
    if "/.codex/" in normalized or "/rollout-" in normalized:
        return "codex"
    return "claude-code"


def discover_session_files(
    source: str = "all",
    paths: list[str] | None = None,
    since_ms: float | None = None,
    home_dir: str | None = None,
) -> list[DiscoveredFile]:
    files: list[DiscoveredFile] = []

    if paths:
        for raw_path in paths:
            target = os.path.abspath(raw_path)
            if not os.path.exists(target):
                continue
            inferred: SessionSource = (
                detect_source_from_path(target) if source == "all" else source  # type: ignore[assignment]
            )
            if os.path.isdir(target):
                _collect_jsonl_files(target, inferred, since_ms, files)
            elif os.path.isfile(target) and target.endswith(".jsonl"):
                mtime_ms = os.stat(target).st_mtime * 1000.0
                if since_ms is None or mtime_ms >= since_ms:
                    files.append(DiscoveredFile(file_path=target, source=inferred, mtime_ms=mtime_ms))
    else:
        home = home_dir or str(Path.home())
        if source in ("all", "claude-code"):
            env_claude = os.environ.get("CLAUDE_CONFIG_DIR")
            claude_dir = os.path.join(env_claude, "projects") if env_claude else os.path.join(home, ".claude", "projects")
            _collect_jsonl_files(claude_dir, "claude-code", since_ms, files)
        if source in ("all", "pi"):
            env_pi = os.environ.get("PI_CODING_AGENT_DIR")
            pi_dir = os.path.join(env_pi, "sessions") if env_pi else os.path.join(home, ".pi", "agent", "sessions")
            _collect_jsonl_files(pi_dir, "pi", since_ms, files)
        if source in ("all", "codex"):
            env_codex = os.environ.get("CODEX_HOME")
            codex_dir = os.path.join(env_codex, "sessions") if env_codex else os.path.join(home, ".codex", "sessions")
            _collect_jsonl_files(codex_dir, "codex", since_ms, files)

    files.sort(key=lambda f: f.mtime_ms, reverse=True)
    return files


def parse_discovered_file(file: DiscoveredFile) -> ParsedSession | None:
    if file.source == "pi":
        return (
            parse_pi_session_file(file.file_path)
            or parse_claude_session_file(file.file_path)
            or parse_codex_session_file(file.file_path)
        )
    if file.source == "codex":
        return (
            parse_codex_session_file(file.file_path)
            or parse_claude_session_file(file.file_path)
            or parse_pi_session_file(file.file_path)
        )
    return (
        parse_claude_session_file(file.file_path)
        or parse_pi_session_file(file.file_path)
        or parse_codex_session_file(file.file_path)
    )
