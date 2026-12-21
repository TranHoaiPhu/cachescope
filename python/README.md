# cachescope-cli

Pure-Python, zero-dependency port of [cachescope](https://github.com/TranHoaiPhu/cachescope): offline prompt cache analyzer, root-cause waste debugger, and 5m vs 1h TTL break-even simulator for **Claude Code**, **Pi**, and **OpenAI Codex CLI** JSONL transcripts.

> Published as `cachescope-cli` on PyPI because `cachescope` is already taken by an unrelated project. The CLI command is still `cachescope`.

## Install & Run

Run without installing using `uvx`:

```bash
uvx --from cachescope-cli cachescope --since 7d
```

Or install globally with `pipx` or `pip`:

```bash
pipx install cachescope-cli
# or
pip install cachescope-cli
```

## CLI Usage

```bash
cachescope --source claude-code --since 7d
cachescope --source pi --project my-app
cachescope --source codex --since 30d
cachescope ./path/to/session.jsonl --json
cachescope --since 24h --max-waste 2.00   # exits with code 2 if waste > $2.00
```

## MCP Server (stdio)

```bash
uvx --from cachescope-cli cachescope --mcp
```

Client config:

```json
{
  "mcpServers": {
    "cachescope": {
      "command": "uvx",
      "args": ["--from", "cachescope-cli", "cachescope", "--mcp"]
    }
  }
}
```

Exposes read-only local tools `audit_prompt_cache` and `diagnose_cache_misses`.

## Python API

```python
from cachescope_cli import analyze_sessions, discover_session_files, parse_discovered_file

files = discover_session_files(source="all")
sessions = [s for f in files if (s := parse_discovered_file(f)) is not None]
report = analyze_sessions(sessions, scanned_files=len(files))
print(report.total_wasted_cost, report.ttl_simulation.recommended_ttl)
```

## Source & License

MIT — https://github.com/TranHoaiPhu/cachescope
