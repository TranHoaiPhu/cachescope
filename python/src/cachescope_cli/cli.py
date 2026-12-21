from __future__ import annotations

import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from typing import Callable

from .analyzer import DEFAULT_NOISE_FLOOR_TOKENS, LONG_TTL_MS, SHORT_TTL_MS, analyze_sessions
from .format import format_report
from .mcp_server import start_mcp_server
from .parsers import discover_session_files, parse_discovered_file, parse_timestamp_ms
from .types import ParsedSession

VERSION = "0.2.0"

HELP_TEXT = f"""cachescope v{VERSION}
Prompt cache forensics, waste attribution, and 5m vs 1h TTL break-even analysis
for Claude Code, Pi, and OpenAI Codex CLI sessions.

Usage:
  cachescope [paths...] [options]

Options:
  --source <claude-code|pi|codex|all>  Session source to scan (default: all)
  --since <duration|date>              Only scan files modified since (e.g. 24h, 7d, 30d, 2026-11-01)
  --project <substring>                Filter sessions by project name
  --top <n>                            Number of top projects/misses to display (default: 5)
  --ttl <5m|1h>                        Default assumed cache TTL (default: 5m)
  --noise-floor <tokens>               Ignore misses <= tokens (default: {DEFAULT_NOISE_FLOOR_TOKENS})
  --max-waste <usd>                    Exit with code 2 if total cache waste exceeds USD
  --json                               Emit full report as JSON
  --mcp                                Run as a stdio MCP server
  --no-color                           Disable ANSI colors
  -v, --version                        Print version
  -h, --help                           Show this help
"""

_REL_RE = re.compile(r"^(\d+)([mhdw])$", re.I)


@dataclass
class CliArgs:
    source: str = "all"
    since_ms: float | None = None
    project: str | None = None
    paths: list[str] = field(default_factory=list)
    top: int = 5
    ttl_ms: float = SHORT_TTL_MS
    noise_floor: int = DEFAULT_NOISE_FLOOR_TOKENS
    json_output: bool = False
    mcp: bool = False
    no_color: bool = False
    max_waste: float | None = None
    help: bool = False
    version: bool = False


def parse_since(value: str, now_ms: float | None = None) -> float:
    ref_ms = time.time() * 1000.0 if now_ms is None else now_ms
    rel = _REL_RE.match(value.strip())
    if rel:
        amount = int(rel.group(1))
        unit = rel.group(2).lower()
        mult = {"m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 7 * 86_400_000}[unit]
        return ref_ms - amount * mult
    parsed = parse_timestamp_ms(value)
    if parsed <= 0:
        raise ValueError(f"Invalid --since value: {value}")
    return parsed


def parse_cli_args(argv: list[str], now_ms: float | None = None) -> CliArgs:
    args = CliArgs()
    i = 0
    while i < len(argv):
        token = argv[i]
        if token in ("-h", "--help"):
            args.help = True
        elif token in ("-v", "--version"):
            args.version = True
        elif token == "--json":
            args.json_output = True
        elif token == "--mcp":
            args.mcp = True
        elif token == "--no-color":
            args.no_color = True
        elif token == "--source":
            i += 1
            val = argv[i] if i < len(argv) else ""
            if val not in ("claude-code", "pi", "codex", "all"):
                raise ValueError(f"Invalid --source value: {val}")
            args.source = val
        elif token == "--since":
            i += 1
            if i >= len(argv) or not argv[i]:
                raise ValueError("--since requires a value")
            args.since_ms = parse_since(argv[i], now_ms)
        elif token == "--project":
            i += 1
            if i >= len(argv) or not argv[i]:
                raise ValueError("--project requires a value")
            args.project = argv[i]
        elif token == "--top":
            i += 1
            raw = argv[i] if i < len(argv) else ""
            try:
                val = int(raw)
            except ValueError as exc:
                raise ValueError("--top must be a positive integer") from exc
            if val < 1:
                raise ValueError("--top must be a positive integer")
            args.top = val
        elif token == "--ttl":
            i += 1
            val = argv[i] if i < len(argv) else ""
            if val == "5m":
                args.ttl_ms = SHORT_TTL_MS
            elif val == "1h":
                args.ttl_ms = LONG_TTL_MS
            else:
                raise ValueError(f"Invalid --ttl value: {val} (expected 5m or 1h)")
        elif token == "--noise-floor":
            i += 1
            raw = argv[i] if i < len(argv) else ""
            try:
                val = int(raw)
            except ValueError as exc:
                raise ValueError("--noise-floor must be a non-negative integer") from exc
            if val < 0:
                raise ValueError("--noise-floor must be a non-negative integer")
            args.noise_floor = val
        elif token == "--max-waste":
            i += 1
            raw = argv[i] if i < len(argv) else ""
            try:
                val_f = float(raw)
            except ValueError as exc:
                raise ValueError("--max-waste must be a non-negative number") from exc
            if val_f < 0:
                raise ValueError("--max-waste must be a non-negative number")
            args.max_waste = val_f
        elif token.startswith("-"):
            raise ValueError(f"Unknown option: {token}")
        else:
            args.paths.append(token)
        i += 1
    return args


def run_cli(
    argv: list[str],
    *,
    stdout: Callable[[str], None] | None = None,
    stderr: Callable[[str], None] | None = None,
    is_tty: bool | None = None,
) -> int:
    out_fn = stdout or (lambda text: sys.stdout.write(f"{text}\n"))
    err_fn = stderr or (lambda text: sys.stderr.write(f"{text}\n"))
    tty = sys.stdout.isatty() if is_tty is None else is_tty

    try:
        args = parse_cli_args(argv)
    except ValueError as exc:
        err_fn(f"cachescope: {exc}")
        return 1

    if args.help:
        out_fn(HELP_TEXT.rstrip())
        return 0
    if args.version:
        out_fn(VERSION)
        return 0
    if args.mcp:
        start_mcp_server()
        return 0

    discovered = discover_session_files(
        source=args.source,
        since_ms=args.since_ms,
        paths=args.paths if args.paths else None,
    )

    sessions: list[ParsedSession] = []
    for f in discovered:
        parsed = parse_discovered_file(f)
        if parsed is None:
            continue
        if args.project and args.project.lower() not in parsed.project.lower():
            continue
        sessions.append(parsed)

    report = analyze_sessions(
        sessions,
        noise_floor_tokens=args.noise_floor,
        default_ttl_ms=args.ttl_ms,
        top_limit=args.top,
        scanned_files=len(discovered),
    )

    if args.json_output:
        out_fn(json.dumps(report.to_dict(), indent=2))
    else:
        use_color = (not args.no_color) and (not os.environ.get("NO_COLOR")) and tty
        out_fn(format_report(report, color=use_color, top_limit=args.top))

    if args.max_waste is not None and report.total_wasted_cost > args.max_waste:
        return 2
    return 0


def main() -> None:
    raise SystemExit(run_cli(sys.argv[1:]))


if __name__ == "__main__":
    main()
