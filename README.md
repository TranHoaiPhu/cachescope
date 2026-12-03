# cachescope

[![CI](https://github.com/TranHoaiPhu/cachescope/actions/workflows/ci.yml/badge.svg)](https://github.com/TranHoaiPhu/cachescope/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

**Prompt cache analyzer, token waste debugger, and 5m vs 1h TTL ROI simulator for Claude Code, Pi, and OpenAI Codex CLI.**

Works as a zero-dependency CLI (`npx cachescope`), a [Pi package](https://pi.dev/packages) (`pi install npm:cachescope`), a **Claude Code plugin**, an **Agent Skill**, and a stdio **MCP server** for Cursor, Windsurf, VS Code, and Claude Code.

![cachescope preview](assets/preview.png)

## Why cachescope?

Token counters like `ccusage` show *how much* you spent; `cachescope` shows *why* your prompt cache broke and how to stop paying full price for tokens you already sent:

1. **Exact dollar waste vs savings** computed directly from local JSONL transcripts (offline, zero API keys).
2. **Root-cause attribution** for every cache miss:
   - `ttl_expired` — idle gap exceeded the cache TTL (> 5m or > 1h)
   - `prefix_mutation` — previously cached prefix invalidated *within* TTL on the same model (dynamic system prompt timestamps, MCP tool list churn, mid-session rewrites, or eviction)
   - `uncached_tail` — large uncached input suffix re-billed across turns without a cache breakpoint (e.g., proxy/gateway stripping `cache_control`)
   - `model_switch` — model changed mid-session on a large context
3. **5m vs 1h TTL break-even simulator** — replays your actual Claude session timestamps and prompt sizes under 5m (1.25x write) vs 1h (2.0x write) pricing and tells you whether switching to 1h TTL (`PI_CACHE_RETENTION=long` / extended TTL) saves or loses money on your real idle cadence.

## Install & Usage

### 1. Standalone CLI (Claude Code + Pi + Codex CLI)

```bash
npx cachescope
```

Filter by harness, time range, project, or enforce a CI waste gate:

```bash
npx cachescope --source claude-code --since 7d
npx cachescope --source pi --project my-app
npx cachescope --source codex --since 30d
npx cachescope ./path/to/session.jsonl --json
npx cachescope --since 24h --max-waste 2.00   # exits with code 2 if waste > $2.00
```

### 2. Pi Coding Agent (`pi-package`)

```bash
pi install npm:cachescope
```

Bundled resources auto-discovered by Pi:
- **Live footer indicator:** `cache 95.7% | waste $0.42 | ttl 3m 48s` showing session hit rate, dollar waste, and countdown before TTL expiry.
- **`/cache-audit` command:** inspect the active session branch, or run `/cache-audit all`, `/cache-audit pi`, `/cache-audit claude-code`, or `/cache-audit codex`.
- **`/cache-fix` prompt template** and **`cachescope` skill** for diagnosing and fixing waste directly inside Pi.

### 3. Claude Code Plugin

```bash
/plugin marketplace add TranHoaiPhu/cachescope
/plugin install cachescope@cachescope
```

Installs the `cachescope` skill and registers the `cachescope` MCP server automatically via `.mcp.json`.

### 4. MCP Server (Claude Code, Cursor, Windsurf, VS Code, Codex, Cline)

Run directly over stdio with zero dependencies:

```bash
npx -y cachescope --mcp
```

Add to your MCP client config (`mcp.json` / `.mcp.json` / `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "cachescope": {
      "command": "npx",
      "args": ["-y", "cachescope", "--mcp"]
    }
  }
}
```

Exposed MCP tools:
- `audit_prompt_cache` — full cache audit, root-cause breakdown, 5m vs 1h TTL ROI, and concrete recommendations.
- `diagnose_cache_misses` — worst individual cache misses with idle durations and remediation advice.

### 5. Agent Skill (`skills.sh` / Codex / Cursor / Claude Code)

```bash
npx skills add TranHoaiPhu/cachescope
```

## Supported Session Logs

| Harness | Auto-discovered location | Accurate handling |
| --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` (`$CLAUDE_CONFIG_DIR`) | Deduplicates streaming chunks by `message.id`, separates `isSidechain` subagents, tracks `compact_boundary` resets and 1h `ephemeral_1h_input_tokens` |
| **Pi** | `~/.pi/agent/sessions/**/*.jsonl` (`$PI_CODING_AGENT_DIR`) | Walks active leaf branch via `id` / `parentId`, handles `compaction` / `branch_summary` resets, tracks `cache_warm` refreshes and `responseModel` |
| **OpenAI Codex CLI** | `~/.codex/sessions/**/*.jsonl` (`$CODEX_HOME`) | Deduplicates `token_count` snapshots by cumulative totals, subtracts `cached_input_tokens` from `input_tokens`, tracks `turn_context` models and compaction resets |

## CLI Options

| Flag | Description |
| --- | --- |
| `--source <claude-code\|pi\|codex\|all>` | Limit scan to one harness or all (default: `all`) |
| `--since <duration\|date>` | Filter files by mtime (`30m`, `24h`, `7d`, `4w`, or ISO date) |
| `--project <substring>` | Match project name substring |
| `--top <n>` | Rows shown for top projects and largest misses (default: `5`) |
| `--ttl <5m\|1h>` | Assumed default TTL when logs do not specify 1h cache creation (default: `5m`) |
| `--noise-floor <tokens>` | Ignore misses at or below this size (default: `1024`) |
| `--max-waste <usd>` | Exit with code `2` when total waste exceeds `<usd>` |
| `--json` | Emit full machine-readable JSON report |
| `--mcp` | Run as a JSON-RPC 2.0 stdio MCP server |
| `--no-color` | Disable ANSI formatting |

## Programmatic API

```ts
import { discoverSessionFiles, parseDiscoveredFile, analyzeSessions } from "cachescope";

const files = discoverSessionFiles({ source: "all" });
const sessions = files.map(parseDiscoveredFile).filter((s) => s !== undefined);
const report = analyzeSessions(sessions);
console.log(report.totalWastedCost, report.ttlSimulation);
```

## License

MIT
