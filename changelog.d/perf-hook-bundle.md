### Changed

- **A prompt hook turn runs about 3.5 times faster.** `bin/hippo.js` now loads `dist/bundle/cli.js`, one rolldown build of `dist/cli.js` that a hook turn reads from 7 files, and the same turn prints the same bytes. `npm run build` makes the bundle after `tsc`, and `npm pack` ships it next to `dist/`, which grows the tarball by about 0.9 MB.
- **`PACKAGE_ROOT` moved to `src/host/package-root.ts` and finds hippo's own `package.json`.** The worker, reader thread and sleep child paths, the hermes plugin source and the package version resolve from it, so they work from `src`, `dist` and `dist/bundle`.

### Internal

- **`check-cli-start` records the hook turn.** A new `hook` row lists the bundle files a pinned-memory hook turn loads, and fails on a new bundle file or any dist file outside the bundle. The process tests refuse to start on a missing or old `dist/bundle`. `AGENTS.md` says to run `npm run build` before running bin after `tsc`.
