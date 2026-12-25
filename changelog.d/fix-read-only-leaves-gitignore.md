### Fixed

- **`HIPPO_READ_ONLY=1` no longer changes the `.gitignore` in a store's folder.** The first read of an older store added lines to that file, or made it, though read-only mode promises to write nothing.
