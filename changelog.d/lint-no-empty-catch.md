### Internal

- **A swallowed error now fails lint.** The new anti-slop rule `no-swallowed-error` flags a `catch` that runs no statement (a comment does not count) and a `.catch` or `.then` rejection handler that does nothing, such as `() => {}` or `() => undefined`. It covers every file oxlint lints. The 71 old hits are fixed: each catch now names the one failure it expects and rethrows the rest, logs the error, or waits with `Promise.allSettled`. `.oxlint-baseline.json` stays empty, so the lint ratchet fails on any new hit.
