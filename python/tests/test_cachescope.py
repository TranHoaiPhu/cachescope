from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from cachescope_cli import (  # noqa: E402
    __version__,
    analyze_sessions,
    get_model_pricing,
    handle_mcp_request,
    parse_claude_session_content,
    parse_codex_session_content,
    parse_pi_session_content,
    run_cli,
)
from cachescope_cli.types import ParsedSession, ParsedTurn, TurnUsage  # noqa: E402


def _make_claude_fixture() -> str:
    return "\n".join(
        [
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "timestamp": "2026-11-01T10:00:00.000Z",
                    "message": {
                        "id": "m1",
                        "model": "claude-opus-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 10, "cache_creation_input_tokens": 100000, "cache_read_input_tokens": 0},
                    },
                }
            ),
            # Duplicate streaming chunk with larger output tokens supersedes previous chunk.
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "timestamp": "2026-11-01T10:00:01.000Z",
                    "message": {
                        "id": "m1",
                        "model": "claude-opus-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 50, "cache_creation_input_tokens": 100000, "cache_read_input_tokens": 0},
                    },
                }
            ),
            # TTL expired miss (10m later).
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "timestamp": "2026-11-01T10:10:01.000Z",
                    "message": {
                        "id": "m2",
                        "model": "claude-opus-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 40, "cache_creation_input_tokens": 105000, "cache_read_input_tokens": 0},
                    },
                }
            ),
            # Prefix mutation within TTL.
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "timestamp": "2026-11-01T10:11:01.000Z",
                    "message": {
                        "id": "m3",
                        "model": "claude-opus-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 20, "cache_creation_input_tokens": 80000, "cache_read_input_tokens": 30000},
                    },
                }
            ),
            # Model switch.
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "timestamp": "2026-11-01T10:11:31.000Z",
                    "message": {
                        "id": "m4",
                        "model": "claude-sonnet-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 20, "cache_creation_input_tokens": 110000, "cache_read_input_tokens": 0},
                    },
                }
            ),
            # Sidechain turn isolated from main stream.
            json.dumps(
                {
                    "type": "assistant",
                    "sessionId": "cc-1",
                    "cwd": "/work/api",
                    "isSidechain": True,
                    "agentId": "sub1",
                    "timestamp": "2026-11-01T10:11:32.000Z",
                    "message": {
                        "id": "s1",
                        "model": "claude-sonnet-4-6",
                        "usage": {"input_tokens": 0, "output_tokens": 15, "cache_creation_input_tokens": 20000, "cache_read_input_tokens": 0},
                    },
                }
            ),
        ]
    )


def _make_pi_fixture() -> str:
    return "\n".join(
        [
            json.dumps({"type": "session", "id": "pi-1", "cwd": "/work/web"}),
            json.dumps(
                {
                    "type": "message",
                    "id": "n1",
                    "parentId": None,
                    "timestamp": "2026-11-01T12:00:00.000Z",
                    "message": {
                        "role": "assistant",
                        "provider": "anthropic",
                        "model": "claude-sonnet-4-6",
                        "usage": {"input": 40000, "output": 20, "cacheRead": 0, "cacheWrite": 20000},
                    },
                }
            ),
            # Abandoned branch leaf (not ancestor of n2).
            json.dumps(
                {
                    "type": "message",
                    "id": "abandoned",
                    "parentId": "n1",
                    "timestamp": "2026-11-01T12:00:10.000Z",
                    "message": {
                        "role": "assistant",
                        "provider": "anthropic",
                        "model": "claude-sonnet-4-6",
                        "usage": {"input": 99000, "output": 10, "cacheRead": 0, "cacheWrite": 0},
                    },
                }
            ),
            # Active leaf referencing n1 -> triggers uncached_tail.
            json.dumps(
                {
                    "type": "message",
                    "id": "n2",
                    "parentId": "n1",
                    "timestamp": "2026-11-01T12:00:30.000Z",
                    "message": {
                        "role": "assistant",
                        "provider": "anthropic",
                        "model": "claude-sonnet-4-6",
                        "usage": {"input": 45000, "output": 20, "cacheRead": 20000, "cacheWrite": 0},
                    },
                }
            ),
        ]
    )


def _make_codex_fixture() -> str:
    return "\n".join(
        [
            json.dumps({"type": "session_meta", "payload": {"session_id": "cx-1", "cwd": "/work/worker"}}),
            json.dumps({"type": "turn_context", "payload": {"model": "gpt-5"}}),
            json.dumps(
                {
                    "type": "event_msg",
                    "timestamp": "2026-11-01T14:00:00.000Z",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 50000, "cached_input_tokens": 0, "output_tokens": 50},
                            "total_token_usage": {"total_tokens": 50050},
                        },
                    },
                }
            ),
            # Repeated cumulative snapshot should be skipped.
            json.dumps(
                {
                    "type": "event_msg",
                    "timestamp": "2026-11-01T14:00:05.000Z",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 50000, "cached_input_tokens": 0, "output_tokens": 50},
                            "total_token_usage": {"total_tokens": 50050},
                        },
                    },
                }
            ),
            json.dumps(
                {
                    "type": "event_msg",
                    "timestamp": "2026-11-01T14:01:00.000Z",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 52000, "cached_input_tokens": 48000, "output_tokens": 50},
                            "total_token_usage": {"total_tokens": 102100},
                        },
                    },
                }
            ),
        ]
    )


class TestCachescope(unittest.TestCase):
    def test_parsers_and_dedup(self) -> None:
        cc = parse_claude_session_content(_make_claude_fixture(), "/tmp/cc.jsonl")
        self.assertIsNotNone(cc)
        assert cc is not None
        self.assertEqual(len(cc.turns), 5)
        self.assertEqual(cc.turns[0].usage.output, 50)  # type: ignore[union-attr]

        pi = parse_pi_session_content(_make_pi_fixture(), "/tmp/pi.jsonl")
        self.assertIsNotNone(pi)
        assert pi is not None
        self.assertEqual(len(pi.turns), 2)

        cx = parse_codex_session_content(_make_codex_fixture(), "/tmp/rollout-1.jsonl")
        self.assertIsNotNone(cx)
        assert cx is not None
        self.assertEqual(len(cx.turns), 2)
        self.assertEqual(cx.turns[1].usage.input, 4000)  # type: ignore[union-attr]
        self.assertEqual(cx.turns[1].usage.cache_read, 48000)  # type: ignore[union-attr]

    def test_pricing_opus_variants(self) -> None:
        self.assertEqual(get_model_pricing("claude-opus-4-1-20250805").input, 15)  # type: ignore[union-attr]
        self.assertEqual(get_model_pricing("claude-opus-4-20250514").input, 15)  # type: ignore[union-attr]
        self.assertEqual(get_model_pricing("claude-opus-4-6").input, 5)  # type: ignore[union-attr]
        self.assertEqual(get_model_pricing("claude-opus-4-7").input, 5)  # type: ignore[union-attr]

    def test_analyzer_causes_and_ttl(self) -> None:
        session = ParsedSession(
            source="claude-code",
            session_id="s1",
            file_path="/tmp/s1.jsonl",
            project="demo",
            turns=[
                ParsedTurn(
                    kind="assistant",
                    timestamp_ms=1000,
                    model="claude-opus-4-6",
                    stream_key="main",
                    usage=TurnUsage(0, 10, 0, 150000, 0),
                ),
                ParsedTurn(
                    kind="assistant",
                    timestamp_ms=1000 + 10 * 60_000,
                    model="claude-opus-4-6",
                    stream_key="main",
                    usage=TurnUsage(0, 10, 0, 152000, 0),
                ),
            ],
        )
        report = analyze_sessions([session])
        self.assertEqual(report.total_miss_count, 1)
        self.assertEqual(report.causes["ttl_expired"].tokens, 150000)
        self.assertEqual(report.ttl_simulation.recommended_ttl, "1h")

    def test_cli_and_mcp(self) -> None:
        out: list[str] = []
        self.assertEqual(run_cli(["--version"], stdout=out.append), 0)
        self.assertEqual(out, [__version__])

        init = handle_mcp_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
        self.assertEqual(init["result"]["protocolVersion"], "2025-06-18")  # type: ignore[index]
        tools = handle_mcp_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]  # type: ignore[index]
        self.assertEqual([t["name"] for t in tools], ["audit_prompt_cache", "diagnose_cache_misses"])
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in tools))

    def test_parity_with_node_oracle(self) -> None:
        node = shutil.which("node")
        dist_cli = ROOT / "dist" / "cli.js"
        if not node or not dist_cli.exists():
            self.skipTest("Node dist/cli.js oracle not built")

        with tempfile.TemporaryDirectory(prefix="cachescope-py-parity-") as tmp:
            cc_dir = Path(tmp) / "cc"
            pi_dir = Path(tmp) / ".pi" / "agent" / "sessions"
            cx_dir = Path(tmp) / ".codex" / "sessions"
            cc_dir.mkdir(parents=True)
            pi_dir.mkdir(parents=True)
            cx_dir.mkdir(parents=True)
            (cc_dir / "cc.jsonl").write_text(_make_claude_fixture(), encoding="utf-8")
            (pi_dir / "pi.jsonl").write_text(_make_pi_fixture(), encoding="utf-8")
            (cx_dir / "rollout-1.jsonl").write_text(_make_codex_fixture(), encoding="utf-8")

            py_out: list[str] = []
            py_code = run_cli([tmp, "--json", "--max-waste", "0.10"], stdout=py_out.append)
            py_report = json.loads("\n".join(py_out))

            proc = subprocess.run(
                [node, str(dist_cli), tmp, "--json", "--max-waste", "0.10"],
                capture_output=True,
                text=True,
                check=False,
            )
            node_report = json.loads(proc.stdout)

            self.assertEqual(py_code, 2)
            self.assertEqual(proc.returncode, 2)
            for key in (
                "scannedFiles",
                "sessionsAnalyzed",
                "turnsAnalyzed",
                "totalPromptTokens",
                "totalCacheReadTokens",
                "totalCacheWriteTokens",
                "totalMissCount",
                "totalMissedTokens",
            ):
                self.assertEqual(py_report[key], node_report[key], f"Mismatch on {key}")
            for key in ("overallHitRate", "totalWastedCost", "totalSavedCost"):
                self.assertAlmostEqual(py_report[key], node_report[key], places=9, msg=f"Mismatch on {key}")
            self.assertEqual(py_report["causes"].keys(), node_report["causes"].keys())
            for cause in py_report["causes"]:
                self.assertEqual(py_report["causes"][cause]["count"], node_report["causes"][cause]["count"])
                self.assertEqual(py_report["causes"][cause]["tokens"], node_report["causes"][cause]["tokens"])
                self.assertAlmostEqual(py_report["causes"][cause]["cost"], node_report["causes"][cause]["cost"], places=9)
            self.assertEqual(
                py_report["ttlSimulation"]["recommendedTtl"],
                node_report["ttlSimulation"]["recommendedTtl"],
            )
            self.assertAlmostEqual(
                py_report["ttlSimulation"]["savings1hVs5m"],
                node_report["ttlSimulation"]["savings1hVs5m"],
                places=9,
            )


if __name__ == "__main__":
    unittest.main()
