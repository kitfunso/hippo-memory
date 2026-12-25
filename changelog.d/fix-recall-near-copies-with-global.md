### Fixed

- **`--mmr-lambda` and `--no-mmr` work again when a global note is in the results.** One global note undid the step that keeps near copies apart. The step now runs once, on the merged list. So the default order can change after the first result; `--no-mmr` ranks by score alone, as before.
