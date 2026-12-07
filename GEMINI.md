# cachescope

Standing guidance when auditing prompt cache efficiency, investigating token spend, or tuning cache TTL retention across Claude Code, Pi, and Codex CLI sessions:

- Measure local transcripts before advising: call the `audit_prompt_cache` / `diagnose_cache_misses` MCP tools or run `npx -y cachescope --no-color --since 7d`.
- Separate waste by exact root cause (`ttl_expired`, `prefix_mutation`, `uncached_tail`, `model_switch`) before suggesting prompt or configuration changes.
- Check the 5m vs 1h TTL break-even simulation (`savings1hVs5m`) before recommending 1-hour cache retention; extended writes cost 2x vs 1.25x for 5m writes.
- Keep analysis strictly offline on local session JSONL files without sending raw transcripts or prompts to external services.
