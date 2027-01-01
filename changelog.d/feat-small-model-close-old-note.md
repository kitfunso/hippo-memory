### Added

- **A sleep can close an old note that a newer one replaced.** Set `{"smallModel": {"closeOldNote": true}}` in a project store's `config.json`; it is off by default. A model names the old notes that a new note makes untrue: your `HIPPO_LLM_BASE_URL` endpoint, or `claude-sonnet-5-6` with `ANTHROPIC_API_KEY`. Hippo closes each one its rules allow, so recall shows the newer note. No note's text changes; a merged memory that quotes a closed note is rewritten without it. `hippo supersede --undo <old id>` opens a closed note again and leaves the newer note as it is. Pinned notes, your rules, imported notes, personal notes and notes of another writer, scope, project or tenant are never closed.

No ledger row: a new switch, off by default.
