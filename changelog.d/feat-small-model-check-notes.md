### Added

- **A small model can check each found memory before the prompt hook sends it.** Turn it on with `{"smallModel":{"checkRecall":true}}` in a store's `config.json`; it is off by default and needs `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL`. A prompt then gets only the memories that help with it, and pinned rules stay. Each prompt sends its first 4,000 characters and up to 20 found memories, with secrets masked, and can wait up to 3 seconds more. When the model is late or fails, the prompt gets what it gets today. The check runs in the `hippo context` prompt hook and in `POST /v1/context/prompt`.

No ledger row: a new switch, off by default.
