### Added

- **A small model can report which new notes replace, contradict or repeat an older one.** Set `{"smallModel": {"sortPairs": true}}` in a store's `config.json`; it is off by default. At the end of `hippo sleep`, the model set for hippo sorts each new note against older notes of the same tenant, scope and project. `hippo conflicts` shows the report, and `--json` adds `sorted`. No note and no search result changes. Each note goes out whole, with secrets masked, or not at all.

No ledger row: a new switch, off by default.
