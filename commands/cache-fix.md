---
description: Diagnose the largest prompt cache misses and recommend concrete fixes backed by transcript numbers
---
Run `diagnose_cache_misses` (or `npx -y cachescope --no-color --since 7d --top 8`) and summarize:
1. Overall cache hit rate, dollars saved, and dollars wasted.
2. The #1 root cause of cache waste (`ttl_expired`, `prefix_mutation`, `uncached_tail`, or `model_switch`).
3. Whether switching between 5m and 1h cache TTL saves money according to the simulation.
4. Concrete configuration or prompt fixes for the highest-waste project without guessing.
