# The prompt hook loads the embedding model on a thread, without the package

Date: 2026-12-31
Status: accepted
Links: docs/plans/2026-12-31-speed-slowest-path.md; docs/decisions/2026-12-24-prompt-recall-by-meaning.md;
docs/decisions/2026-12-16-onnx-thread-cap.md

## Context

The prompt hook is the path a person waits on most: 60 prompts a day at 0.59 s on a store of 5,000 notes. Almost
half of that went to loading Transformers.js and the model, one after the other with the store reads. Another
130 ms went to a stream over the 90 MB model file that the package opens and nobody reads, which the process cannot
end before.

## Constraints and evidence

- Linux x64, 4 cores, Node 22.24, Transformers.js 4.3.2, 5,000 made-up notes in each of two stores that slept
  with their vectors. The numbers of the last run are at the end of the plan.
- The vector must be the package's own, bit for bit, since the stored vectors are.
- A process that ends while its thread is inside the runtime's native code aborts: exit code 134 and a line on
  stderr.
- 24 hooks at once on 4 cores: the last one ends after 2.5 to 2.7 s, with the old code after 5.7 to 6.0 s. The host
  ends a hook after 5 s.

## Decision

The hook boots a worker thread as soon as it has read a prompt with words to search by. The thread runs the model on
`onnxruntime-node` and `@huggingface/tokenizers`, the two packages that Transformers.js itself runs it on, while the
main thread loads the hook's code and reads the stores. It repeats what the package does around them: the cut of long
texts, the mean, the unit length in 32 bits, the log level and the telemetry switch. The runtime maps the weights from
their file and gets 2 compute threads.

Only the exact versions that were compared may run there: Transformers.js 4.3.2, tokenizers 0.2.0 and
onnxruntime-node 1.30.0. With any other version the hook loads the package as before. The thread holds the process
open while it has a step to do, and never starts a load later than 1,000 ms after the hook starts.

## Alternatives considered

- The same direct load for `recall`, `remember`, sleep and the server: two reviews found faults in it, and those
  callers keep vectors or live long. It is the next place worth a job.
- 4 compute threads, as every other session has from 8 logical CPUs: 292 ms against 260 ms, since they take the cores
  from the store reads beside them. One text is not the 200 in a row of the thread cap's test.
- Reading the vectors of a store ahead: no gain on a store that has slept.
- Skipping the packing of the weights: 28 ms less, but other bits.
- A model kept in memory by a background process: the job forbids a program that a person did not start.

## Consequences

- The peak memory of one hook falls from 324 to 174 MB.
- A hook that needs no vector after all pays up to 10 ms and 23 MB for a thread it does not use: prompt recall
  switched off, or another model or an API provider named in the config, while the package and the default model are
  on disk. No thread boots for stores that never held a vector, nor with embeddings switched off, so a person whose
  computer cannot run the native runtime can still keep it out of the hook.
- A store from 2.x, or a copied `hippo.db`, lacks the lock file that shows it holds vectors. Its hooks keep the old
  speed until the next sleep or saved note.
- A new release of the tokenizer (0.2.x) reaches new installs by itself, since Transformers.js asks for `^0.2.0`.
  Those hooks are as slow as before, with the same words. The CI job that holds the model goes red then: its test
  fails when the installed versions are not the named ones.
- The same bits and the clean end of the process were proved with the real model on Linux x64 only. Windows and
  macOS ran neither: there the CI tests use stand-in packages. On another processor 2 threads may round a sum in
  another order.

## Reconsider when

- `TRANSFORMERS_VERSION` moves: compare the vectors again and move the two versions in `model-thread.ts` with it.
- Transformers.js stops opening the unread stream, or can load a model without its weights copied.
