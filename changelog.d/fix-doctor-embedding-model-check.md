### Fixed

- **`hippo doctor` no longer says embeddings work when the model was never downloaded.** It now checks that the model files are on disk, and warns with the fix `hippo embed` when the package is installed but the model is missing.
