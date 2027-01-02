### Fixed

- **A Markdown export keeps the scope of a note, so a private note stays private when you import the file.** `hippo export --format markdown` wrote no scope field, and an import opened a private note to other projects and apps. An import of a file from an older release says how many notes came without a scope. A note whose scope mark cannot be read stays out.

No ledger row: the round trip is pinned by tests/store/export-markdown-scope.test.ts.
