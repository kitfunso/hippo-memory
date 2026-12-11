### Changed

- **The command-mode prompt hook starts faster.** `bin/hippo.js` turns on the Node compile cache, and the bundle keeps the hook's own modules in `core.js` and moves the rest to `rest.js`, so a hook turn no longer loads `node:http`, `node:dns` or `node:tls`. A hook turn on a 38k-memory store took 198 ms instead of 243 ms (median of 48 paired turns), with the same output and ledger rows.
