---
description: Run a prompt cache audit on recent sessions and suggest concrete fixes for the largest cache misses
---
Run `npx -y cachescope --no-color --since 7d --top 8` (or use the `audit_prompt_cache` MCP tool if available) and summarize:
1. Overall cache hit rate, dollars saved, and dollars wasted.
2. The #1 root cause of cache waste (`ttl_expired`, `prefix_mutation`, `uncached_tail`, or `model_switch`).
3. Whether switching between 5m and 1h cache TTL saves money according to the simulation.
4. Concrete changes to cut waste in the highest-cost project without guessing.
