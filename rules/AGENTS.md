# cachescope Engineering Rules

Standing rules when auditing prompt cache efficiency, investigating token spend, or tuning cache TTL settings across Claude Code, Pi, and Codex CLI sessions:

- **Measure transcripts before advising.** Load the `cachescope` skill and run `audit_prompt_cache` / `diagnose_cache_misses` (or `cachescope --no-color --since 7d`) against real local session logs instead of guessing hit rates or token waste.
- **Attribute waste to exact root causes.** Separate `ttl_expired`, `prefix_mutation`, `uncached_tail`, and `model_switch` before suggesting configuration or prompt changes.
- **Check break-even math before recommending 1h TTL.** Extended 1-hour prompt cache writes cost 2x vs 1.25x for 5-minute writes; recommend 1h retention only when the measured `savings1hVs5m` figure is positive for that tool or project.
- **Keep forensics strictly local.** Read only local session JSONL transcripts; never upload raw transcripts, prompts, or project paths to external services.
