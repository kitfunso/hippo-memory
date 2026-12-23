### Fixed

- **Recall shows untrusted text as quoted data.** `hippo_recall`, `hippo_context`, `hippo_assemble`, `hippo_drill`, `hippo recall` and the other text listings now print connector text and flagged member text inside the same frame the prompt hook uses. Facts, summaries and profiles made from such a memory carry the same mark. Project briefs keep the mark too. Tags, dedup previews, exports and `recall --json` now show which text is untrusted.

### Added

- **`hippo_recall` and `hippo_context` name each memory.** Each block now shows the memory id and, when there is one, its source link, so an agent can say what it used and where it came from. This adds about 6 tokens a memory, plus about 10 for a link.
