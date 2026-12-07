### Changed

- **Domain code takes its time from the Clock or `wallMs()`.** The code-churn recheck window now starts at the root clock, so a stopped clock (`HIPPO_FAKE_NOW`) and the audit stamps agree. The agent-memory file-time cap, the default replay seed, the eval durations, the reranker outage-warning throttle, the embed-failure notice throttle and the embedding index lock wait use `wallMs()`. `hippo eval` still prints whole-millisecond durations. `detectChurnStale` takes a required `now`; it is not a package export.
- **Eight more files are under `boundaries/no-ambient-clock`.** The eight `src/domain` files leave the rule's second off list. Ten files stay on it: nine in `src/store` for slice 3c, and `claude-hook.ts` until its deadline moves.
