### Fixed

- **`--mmr-lambda`, `--embedding-weight` and `wm push --importance` now refuse a number outside 0 to 1.** `hippo recall "..." --mmr-lambda 2` ranked with a setting that means nothing. A working note pushed with `--importance 8` stayed at the top and pushed other notes out. Both now stop with a message and store nothing. Type 1 for the most.
