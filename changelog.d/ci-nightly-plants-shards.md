### Internal

- **The nightly check of old bugs runs in six parts side by side.** It planted 184 bugs one after another, took 73 minutes and grew with each fix. `replay.mjs` takes `--shard <part>/<parts>`, and every proved bug is still planted each night.
- **The check of a zero byte in an older store's scope fails with one text on every Node version.** Its planted bug was proved on Node 24.13 and not on 24.24.
