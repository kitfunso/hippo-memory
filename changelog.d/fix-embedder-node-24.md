### Fixed

- **`hippo init` on Node 24 now finds the embedder that it just installed.** It loaded the package and then said that it could not find it, so the first memories had no vectors and nothing said so. It now says that local embeddings are on, and gives the `hippo embed` command for the memories of that first run.
