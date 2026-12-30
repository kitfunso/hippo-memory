### Internal

- **The nightly check of old bugs runs in six parts side by side.** It planted 184 bugs one after another, took 73 minutes and grew with each fix. `replay.mjs` takes `--shard <part>/<parts>`, and every proved bug is still planted each night. The check for a zero byte in an older store's scope now fails with one text on every Node version.
