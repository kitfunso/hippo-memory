### Added

- **A small model can report which new notes replace, contradict or repeat an older one.** Set `{"smallModel": {"sortPairs": true}}` in a store's `config.json`; it is off by default. At the end of `hippo sleep`, a model sorts each new note against older notes of the same tenant, scope and project: your `HIPPO_LLM_BASE_URL` endpoint, or `claude-sonnet-5-6` with `ANTHROPIC_API_KEY`. `hippo conflicts` shows the report, and `--json` adds `sorted`. No note and no `hippo recall` result changes. When a newer rule that you typed replaced an older one, the older one is no longer printed at a chat start or with a prompt; it stays saved, and `hippo forget` of the newer one brings it back. Each note goes out whole, with known secrets masked, or not at all.

No ledger row: a new switch, off by default; its mends are to code that never shipped.
