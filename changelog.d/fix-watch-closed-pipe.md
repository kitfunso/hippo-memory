### Fixed

- **`hippo watch` saves a failure also when the reader of its output leaves early.** An example is `hippo watch -- npm test | head`. The command runs to its end, and `hippo` keeps its error and its exit code.
