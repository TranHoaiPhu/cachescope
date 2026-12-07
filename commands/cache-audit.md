---
description: Audit local Claude Code, Pi, and Codex CLI prompt cache hit rate, dollar waste, and 5m vs 1h TTL break-even ROI
---
Run the `audit_prompt_cache` MCP tool (or execute `npx -y cachescope --no-color --since 7d` if MCP is unavailable) and report:
1. Overall cache hit rate, dollars saved, and dollars wasted.
2. Waste breakdown by cause (`ttl_expired`, `prefix_mutation`, `uncached_tail`, `model_switch`).
3. 5m vs 1h TTL simulation verdict (`savings1hVs5m`).
4. Top projects by waste and the highest-impact change supported by the numbers.
