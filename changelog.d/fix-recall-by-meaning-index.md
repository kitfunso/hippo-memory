### Fixed

- **Recall by meaning works after `sudo npm install -g`.** The model went into a folder that only root can write, so it never loaded. It now goes to `~/.cache/hippo-models` in that case.
- **`hippo refine --all` refines notes it refined before.** It passed over them.
- **Recall by meaning finds the notes that your agent saves over MCP or HTTP.** Only a note saved in the terminal was indexed at once. Replaced notes, taken-out facts and notes merged by `hippo sleep` are now indexed too. With an embedding service, each such save sends one request. Notes that the MCP or HTTP server merges by itself wait for `hippo embed`.
- **A refined note or a rebuilt summary is found by its new words.** Recall by meaning kept the index of the old text, and `hippo embed` saw nothing to do.
- **One very long note no longer stops `hippo embed`.** The embedding service refused the whole batch at each run. Hippo now sends that batch again with long texts cut to 8,000 characters.
