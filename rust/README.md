# cachescope

Native Rust port of [cachescope](https://github.com/TranHoaiPhu/cachescope): offline prompt cache analyzer, root-cause waste debugger, and 5m vs 1h TTL ROI simulator for **Claude Code**, **Pi**, and **OpenAI Codex CLI** JSONL transcripts.

## Install & Run

```bash
cargo install cachescope
cachescope --since 7d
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
cachescope --mcp
```

Exposes read-only local tools `audit_prompt_cache` and `diagnose_cache_misses` over JSON-RPC 2.0 stdio.

## Rust Library API

```rust
use cachescope::{analyze_sessions, discover_session_files, parse_discovered_file, AuditOptions};

let files = discover_session_files("all", None, None, None);
let sessions: Vec<_> = files.iter().filter_map(parse_discovered_file).collect();
let report = analyze_sessions(&sessions, &AuditOptions::default(), files.len());
println!("waste=${:.2} ttl={:?}", report.total_wasted_cost, report.ttl_simulation.recommended_ttl);
```

## License

MIT — https://github.com/TranHoaiPhu/cachescope
