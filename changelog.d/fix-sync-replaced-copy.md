### Fixed

- **`hippo sync` no longer leaves an old text beside the new one.** When a memory in your global store was replaced after a sync, the next `hippo sync` added the new text and kept the old copy live in the project. The old copy now counts as replaced too.
