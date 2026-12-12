### Fixed

- **The Hermes provider no longer leaves a timed-out hippo call half cleaned up.** Output goes to temporary files instead of pipes, so a grandchild that keeps the output open leaves no reader threads or pipes behind on Windows, and the killed child's exit status is collected within the same one-second grace.
- **The release rehearsal now fails when the `ci / perf` job does not run.** `scripts/ci/full-matrix.json` lists it again, so the list matches the job graph of a tag.
- **The website README guard catches two more slips.** A host wrapped onto a tab- or one-space-indented line is read, a list that an unindented line cuts short fails the guard, and a host icon symbol inside an HTML comment no longer counts as defined.
- **Tools that live docs still name are back.** The sequential-learning runner, traps and adapters (also used by `tools/jaccard-overlap.mjs`), the RSI demo, both recall-corpus builders and the IndexNow submit script with its post-deploy steps return. The RSI demo now runs `hippo init --no-learn`, so it no longer imports the host's agent memories into its sandbox.
