### Fixed

- **`assemble` reports `truncated` only when rows were cut.** A session that holds exactly `rowCap` raw rows loses nothing, and `truncated` is now false for it.
