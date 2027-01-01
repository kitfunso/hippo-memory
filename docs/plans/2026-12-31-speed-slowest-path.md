# Plan: make the slowest path of normal use faster

- Date: 2026-12-31
- Job: speed-1. The mark was set by the owner before this plan.

## Goal

Find the path that a person waits on most in a normal day, name it with numbers, and make it at least
twice as fast at its root. No setting, no background program, no cache that can show an old note.

## How it is measured (written before the first edit)

Quiet machine: 4 cores, one command at a time, no build and no test beside a run. After each command that
starts a detached worker, the harness waits until that worker has ended. The load average goes in each row.

Arms: A is the start code, B is the changed code, C is the start code again. Each run of a path runs every
arm once, and the first arm changes from run to run. C against A is the control: a gain or a loss smaller than
the control gap is not claimed. Each arm gets one untimed run first, for the compile cache.

Stores: worlds of a home folder and a project `alder`, with a project store and a global store: 1,000 and 5,000
made-up notes in each store, with embeddings and without. A world without embeddings runs a copy of hippo with no
Transformers.js package, as `hippo init --no-embeddings` leaves it. Each store slept once with the clock set to
yesterday. With embeddings that sleep came after the vectors, as in normal use, so both stores hold the
`vector-graph-384.bin` that a completed sleep saves from 1,000 vectors up. The mark is judged there. The same
5,000 notes without that file, a store before its first sleep, are reported beside it.
Before each path the stores are put back from a master copy; before each sleep too.
The notes are random words from this repo's docs, so the word spread is that of prose and the meaning is not.

Paths, each through `bin/hippo.js` as the installed hook or the person types it: the prompt hook alone and
beside `hippo serve`, both session-start hooks, the Stop hook, the SessionEnd hook, `remember`, `recall`,
`context --auto --budget 1500`, `sleep`, and `hippo_recall` over MCP stdio, first call with the server start and
later calls. The floor is `node -e 0`. Four prompts share one chat. 30 runs or more each: median, 95th
percentile, slowest.

The recall fault of 28 December (every tenth `recall` slow): 200 recalls in a row on 1,000 notes in each of
two stores, with each run's time kept. If a run takes over 3 times the median, trace that run.

Waiting time in a day = how often a path runs (60 prompts, 15 starts, 15 ends, 60 saves, 30 recalls, 20 typed
saves, 1 sleep; a guess of the owner) times its median on the 5,000 note store with embeddings. The pick is the
path with the most waiting time that a person or an agent waits for, and that has room above the floor.

## The mark

1. The picked path takes at most half its median on the 5,000 note store, and its 95th percentile does not
   rise: 50 runs each, in turn with the start code, and a second time after a pause.
2. No other path gets more than 5 percent slower.
3. The answers of 200 made-up prompts and 200 recalls on both stores are the same byte for byte, start code
   against new code, with a printed duration left out.
4. A note edited by hand in its Markdown copy is still seen, and a deleted note stays away.

A missed mark goes back with its numbers.

## The pick

The prompt hook. On the 5,000 note store with embeddings it runs 60 times a day at 0.59 s, 35 s of waiting, and the
person waits on each one. Next are `recall` (30 at 0.79 s, 24 s) and `remember` (20 at 0.57 s, 11 s). The floor is
22 ms. The start code measured against itself differs by 2 percent at most there.

Where its 590 ms go on that store (time marks in the process, start code): 120 ms of start and store reads, 265 ms
to load the embedding model and embed the prompt, 75 ms to find the nearest rows and pick, and 130 ms after the
block is ready. In that last part Transformers.js goes on reading the 90 MB model file through a stream that
nobody uses, and the process cannot end before it is done. Without the graph file the nearest rows cost 110 ms.

## The build

The hook loads the model on a thread, beside its own start and store reads, on the two packages that Transformers.js
itself runs it on. Nothing else changes its loader: `recall`, `remember`, sleep, `hippo embed`, the server and MCP
keep the package's pipeline, so every stored vector is made as today. An earlier plan gave all of them the direct
load; two reviews found faults in that part, so it is out.

All of it was tried in a copy of the repo. There the hook went from 582 to 265 ms (46 percent) and its peak memory
from 323 to 173 MB.

1. `src/infra/model-thread.ts`, the module the hook sees. `threadModelFiles` says what the thread may run from:
   the default model with `onnx/model.onnx` and its three JSON files on disk, and exactly Transformers.js 4.3.2,
   `@huggingface/tokenizers` 0.2.0 (4.3.2 bundles that version inside itself and asks for `^0.2.0`) and
   `onnxruntime-node` 1.30.0. Anything else gives undefined and a debug line, and the hook embeds as today. The
   first version moves to `src/base/embeddings/local.ts`, and `embedder-install.ts` reads it there.
   `bootModelThread` starts the thread, and `startOnThread(text, loadBy)` has it load and gives an `EarlyRead` of
   the vector. The main thread makes the token ids, cut to the tokenizer config's `model_max_length` as the
   package's `truncateHelper` cuts them (the closing token goes too).
2. `src/infra/model-thread-entry.ts`, the thread, started from `packageRoot()/dist` as the store and dashboard threads
   are. What the package's import sets for the whole process is set here too: `ORT_DISABLE_TELEMETRY`, on the main
   thread before the boot, since native code reads the real environment and not a thread's copy; and the runtime's
   `env.logLevel` to `error`, or native warnings reach stderr. On the first
   message it looks at the clock and loads the weights, or throws when `loadBy` has passed. On the second it runs the
   ids with a mask of ones and zero type ids, takes the mean over the tokens and scales it to unit length, with the
   squares summed in 32 bits as the package does. The session gets 2 compute threads: more take the cores from the
   store reads beside them (292 ms at 4, 260 ms at 2), and 1 makes a long prompt slow. That differs from
   `docs/decisions/2026-12-16-onnx-thread-cap.md`, which is about hundreds of texts in a row; a decision of its own
   records it.
3. `src/infra/onnx-header.ts`, for the thread: the model message without its large weights, each of which names its
   bytes in the same file (ONNX external data), so the runtime maps 90 MB rather than copy it: 85 ms, not 125. The
   session option `model_external_initializers_file_folder_path` names the folder, whatever folder the hook runs in.
4. `src/surface/cli/prompt-start.ts`: for `context --pinned-only`, `runCli` calls it after the flag checks, which
   move ahead of the command's runtime for that, so a refused flag still answers before any input is read. It reads
   the hook's input, and boots the thread when the prompt has words to search by (`promptSearchTerms`), the store's
   folder holds no `server.pid`, its config leaves embeddings on, and 1 agrees. `handleContext` takes the input from
   it. It is a chunk of its own (`hook-start`, 143 KB): `HOOK_START` in `scripts/lib/bundle-inputs.mjs`, listed in
   `HOOK_PATH` too, and one group in `rolldown.config.mjs` between `core` and `hook-path`, so each module stays
   single. `scripts/checks/cli-start-baseline.json` gets the new files. The heavy chunk then loads while the thread
   boots.
5. `context.ts` starts the meaning step before the pools load: `startMeaning` in `context-meaning.ts` runs
   `usableStores`, then `provider.startQuery(text, loadModelBy)`. `meaningRecall` takes the vector and ranks as
   today; `scorePools` does not change.
6. `EmbeddingProvider.startQuery` is new and optional. The local provider answers for the default model with the
   booted thread, or undefined when none was booted. `askingServerFirst` overrides it: undefined when the
   `server.pid` that `detectServer` reads lies in its store's folder, so with a server the hook asks that server.

## Invariants

- The same words on stdout as the start code, for every prompt, in every state of the store. One exception, by the
  clock: a hook so late that the start code answers by words alone may now load in time and answer by meaning.
- A prompt's vector is the package's own, bit for bit. Proved on Linux x64 with AVX2 only, the machine at hand; on
  another processor the runtime may round a sum in another order at 2 threads, which moves a cosine by about 1e-7.
- The thread starts no load later than `loadModelBy`, and nor does the way back after it. The thread itself looks at
  the clock last before its load. A thread that cannot start, throws or ends early costs a debug line, and the hook
  embeds as today if a load may still start. After that time the words answer, as a slow start does today. Beside a
  server that gives no vector the hook loads the package as today, with no second look at the clock.
- The hook exits with code 0 and an empty stderr whatever the thread does and whenever the hook ends.
- With a `hippo serve` on the store the hook asks that server, as today, and no weights load.
- With embeddings off, no model, no vectors or another model, no weights load, as today.
- The prompt never leaves the computer: the thread makes no network call, with telemetry off as the package has it.
- No new dependency, setting, cache, file on disk or process.

## The thread's life

One boot per process, at most. A process that ends while its thread is inside native code aborts: exit code 134 and
a line on stderr, seen in the trial. So the thread holds the process open while it has a step to do (boot, load,
answer) and says `idle` after boot and after load; at zero open steps it is let go. A hook that needs no vector ends
long after the boot is over, so it waits for nothing. After its answer the thread has no listener left and ends by
itself; the process stays held until it has. A throw or an exit reaches `take` through the one promise that
`earlyRead` holds from the boot on, so no rejection is unhandled. A native load that hangs hangs the start code too,
and the host ends the hook after 5 s.

## Limits, failure and order

- The hook's peak memory must not rise where it loads the model. 24 hooks started at once must end no later than
  with the start code: the clock is now read earlier, so on a busy computer more of them load the model.
- Every new step only reads. A blocked or busy store ends the hook's work as today (`rethrowIfStoreBlocked`), from
  `startMeaning` too.
- The thread boots before the store's rows are known, so a hook that ends without a vector pays for one it does not
  use, about 23 MB and up to 10 ms: prompt recall switched off, or another model or provider named, while the
  package and the default model are on disk. The hook looks at the store's folder first. Embeddings switched off
  load no native code, and a `server.pid` there boots no thread: when it did, 24 hooks at once beside a server came
  to their model step later than the start code's. With no `embeddings.lock.db` in either store, the file that each
  vector write leaves, no thread boots. That sign is wrong for a store from 2.x and for a copied `hippo.db`: the
  answers are the same at the old speed, until the next sleep or saved note makes the file.
- Another version of the package, or a newer 0.2.x of its tokenizer, keeps today's time and words. The changelog
  says so.
- `meaningRecall` has one caller, `pickPinned` in `context.ts`. No other signature changes.
- Two slices, each green on its own and under 250 lines of `src/`: the thread and the header (1 to 3); the hook's
  use of it (4 to 6).

## Non-goals

The direct load for `recall` and `remember` (the next place worth a job), the scan of a store without the graph file,
the sleep's Markdown reads, the ONNX options that change the bits, and skipping weight packing (28 ms, but other bits).

## Tests

One contract, one owner file.

- `tests/embeddings/model-thread.process.test.ts`, new, without the model: a child runs the real `dist` module on
  stand-in packages and a small model message made in the test. The vector against the package's own numbers, the ids
  cut at the limit, mask and type ids, the session's options, telemetry off in the process and the log level set;
  large weights named by their bytes and small ones kept. Rows for a thread that throws or ends at boot, for a model
  file cut short, for weights that do not load, for a throw on the ids, and for a boot that ends after `loadBy`, which
  loads no weights. The process stays open to the end of a boot, a load and an answer, and no longer. Each with exit
  code 0 and an empty stderr. `threadModelFiles` gives undefined for each other version and for a missing file.
- `tests/embeddings/local-cache.process.test.ts`, which skips without the model: the package's vector against the
  thread's on 15 texts, exactly (empty, accents, CJK, emoji, a lone surrogate, a special token's name, over 512
  tokens); the real runtime with the process ending during boot, load, answer and beside a load of the package; and
  `bin/hippo.js` on a store with a vector, which must print the near note and never load the package. CI ran that file
  with Transformers.js 4.2.0, where the thread is off, so its pin and its cache key move to 4.3.2, the version
  `hippo init` installs. There a version that differs fails the test: that is the alarm for a new tokenizer.
- `tests/store/context-global-read-order.test.ts`: the vector starts before the task sections and pools load; a
  start that fails in time embeds as before, and one that fails after the deadline answers by words.
- `tests/server/context-prompt-vector.server.test.ts`: the start is never called beside a server nor with embeddings
  off. The hook boots a thread for a prompt with words, none for `ok`, beside a server or without `--pinned-only`, and
  a refused flag reads no input. `tests/embeddings/embedding-provider.test.ts`: another model starts none.
- `tests/surface/bundle.process.test.ts`: the hook's first step loads ahead of the store's code.
- Then the four points of the mark on both stores, prompts over the limit among the 200, 24 hooks at once, memory,
  and prompts of 2,900 letters as a row of their own.

## Results

One command at a time, medians in ms with the 95th percentile in brackets. A is the start code, B the new code, C
the start code again, the three in turn. The two runs of the mark are about 20 minutes apart; the computer was some
6 percent slower than in the earlier runs, in every arm. After these runs only the hook's file checks changed: which
folder they look in, and their order. The last code then gave 662.5 (750.8) to 290.0 (330.7), 43.8 percent, in 50
runs more, and 200 prompts with the same bytes.

| The prompt hook | Runs | A | B | C | B / A |
| --- | --- | --- | --- | --- | --- |
| 5,000 notes, first run | 50 | 623.5 (670.0) | 279.1 (305.9) | 619.0 (705.5) | 44.8% |
| 5,000 notes, second run | 50 | 624.1 (694.1) | 279.6 (301.5) | 630.4 (700.6) | 44.8% |
| 5,000 notes before the first sleep | 50 | 676.5 (738.0) | 318.7 (342.1) | 672.1 (742.2) | 47.1% |
| 1,000 notes | 30 | 598.9 (629.1) | 267.5 (282.5) | 599.9 (632.1) | 44.7% |
| 5,000 notes with no vectors, the model on disk | 40 | 163.6 (180.9) | 163.4 (179.7) | 162.3 (187.8) | 99.9% |
| a new, empty store, the model on disk | 40 | 95.1 (102.0) | 96.4 (107.3) | 94.9 (101.4) | 101.4% |

Two earlier builds of this branch gave 45.5 to 45.7 percent in three more runs of 50, and a verifier who did not write
the code measured 44.9 and 44.3 percent with a harness of their own.

| Path, 5,000 notes with embeddings, 30 runs | Runs a day | A | B | C | Waiting a day, A | Who waits |
| --- | --- | --- | --- | --- | --- | --- |
| prompt hook | 60 | 624.1 | 279.6 | 630.4 | 37.4 s, now 16.8 s | the person, on each prompt |
| `recall` | 30 | 828.9 | 829.6 | 837.5 | 24.9 s | the agent, and so the person |
| `remember` | 20 | 592.4 | 601.9 | 598.8 | 11.8 s | the person or the agent |
| save after a reply | 60 | 85.9 | 87.4 | 86.4 | 5.2 s | nobody, the reply is there |
| chat start, both hooks | 15 | 190.8 | 191.6 | 190.9 | 2.9 s | the person |
| sleep (10 runs, an earlier build) | 1 | 2365.4 | 2393.2 | 2397.9 | 2.4 s | nobody, at night |
| chat end | 15 | 101.4 | 104.2 | 101.4 | 1.5 s | nobody, the chat is over |
| prompt hook beside `hippo serve` | | 238.5 | 244.8 | 241.6 | | the person |
| `context --auto` | | 818.1 | 819.6 | 814.6 | | the agent |
| MCP recall, first call with the start | | 680.6 | 681.5 | 678.6 | | the agent |
| MCP recall, later call | | 277.1 | 273.9 | 275.3 | | the agent |
| `node -e 0`, the floor (an earlier build) | | 21.3 | 21.5 | 21.1 | | |

The runs a day are a guess of the owner. An earlier build ran every path on 1,000 notes and on both sizes with no
embedder: the largest gap there is 2.8 percent, `last-sleep` on 1,000 notes, with the control at 2.7 percent.

- Answers: 200 prompts and 200 recalls on each of the two stores with embeddings, byte for byte the same in A and B,
  with the same rows after them. Each ask had the same fixed clock in every arm, since a score ages by the second.
  With the model out of reach 185 and 188 of the 200 prompts answer otherwise, so the model was in use. An earlier
  build gave the same on the two stores with no embedder.
- A hand edit in a Markdown copy acts as in the start code: it is read when the store is built again from its files.
  With the database in place neither version reads it, and a sleep writes over it. A forgotten note stays away.
- The recall fault of 28 December did not come back: 200 recalls in a row took 196 ms at most on 1,000 notes with no
  embedder (median 125) and 892 ms at most with it (median 741).
- 24 hooks at once, an earlier build: the last ends after 2.5 to 2.7 s, before 5.7 to 6.0 s. Beside a server 5.2 to
  5.9 s, before 5.4 to 5.6 s. A prompt of 2,900 characters: 659 to 364 ms. Peak memory of one hook: 324 to 174 MB.
- The earlier finds: a sleep that has nothing new spends 6 percent of its time on the Markdown copies, not 57, and a
  command looks at `.gitignore` twice. Neither is worth a job of its own on this machine.
- Next: `recall`, 29 percent of the 86.1 s above, and `remember`, 14 percent. Both load the model through the package.
- Not measured: Windows, macOS, and the cross-encoder, whose model this machine cannot download.
