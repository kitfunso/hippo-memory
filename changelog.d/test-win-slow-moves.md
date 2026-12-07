### Internal

- **Two tests moved to the slow project.** They ran past the 5 s unit limit on Windows CI, so they now live in `tests/store/fts-phrase-arg-limit.slow.test.ts` and `tests/capture/capture-reply-rules-copies.slow.test.ts`. Their names are unchanged.
