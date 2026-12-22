### Changed

- **Claude Sonnet 5.6 is now the default model for `hippo sleep`, `hippo remember --extract` and `hippo refine`.** It replaces Claude Sonnet 4.6 when you use `ANTHROPIC_API_KEY` and name no model. To stay on the old one, set `extraction.model` to `claude-sonnet-4-6` in `config.json`. `hippo refine` now reads that setting too; before, it read only `--model`. Each call may now use up to 4,096 output tokens, because Sonnet 5.6 thinks before it answers and that thinking counts against the same limit.

### Fixed

- **Fact extraction now reads a list that the model puts in a code fence.** Before, hippo dropped every fact in such a reply.
- **A Claude reply cut at the token limit is no longer stored.** Before, half of a summary or of a refined memory could be stored as the whole one.
