# ONNX Runtime sessions use 4 threads from 8 logical CPUs

Date: 2026-12-16
Status: accepted
Links: PR #1524; `src/infra/transformers.ts` (`ortSessionOptions`); `changelog.d/perf-onnx-no-spin.md`

## Context

Each ONNX Runtime (ORT) session in the local embedder and the cross-encoder started one busy-waiting thread per core. On a box with 24 logical CPUs one hippo process ran 57 threads, and a few processes kept idle cores at 100%.

## Constraints and evidence

- Measured in WSL, 12 cores and 24 logical CPUs. The CI micro-eval used transformers 4.2.0 and ORT 1.24.3 (the CI pin). The other runs used transformers 4.3.2 and ORT 1.30.0 (the `hippo init` pin).
- Spinning off: micro-eval user CPU fell from 294 and 254 s to 46 and 42 s, but 200 sequential embeds took 3709 ms median against 1048 ms (+254%), and scores +228%. A batch-1 MiniLM runs many small ops, and each op waited for sleeping threads to wake.
- Thread caps, 200 embeds on a quiet box: 1 thread 1654 ms, 2 threads 1641 ms, 4 threads 635 ms, base 630 ms.
- The final code against base e5f2d1b30 (commits 2ba229ada to f0da86fb8, the same runtime options as the merged head): micro-eval user CPU 93 s against 387 s (24%); every head run faster than its base run (head/base time 0.29 to 0.82); 17 threads against 57; identical vectors, scores and fixtures.
- ORT sizes its default pool from the whole machine, not the affinity mask: under `taskset -c 0-3` base and head both ran 57 threads.

## Decision

From 8 logical CPUs, each session gets `intraOpNumThreads: 4`. Below 8, hippo passes no thread option and ORT keeps its default. Spinning stays at the ORT default.

## Alternatives considered

- Spinning off for intra-op and inter-op: about 3.5x slower for one process.
- Inter-op spinning off only: no CPU cut (1181 s against 980 and 1097 s in the probe, on transformers 4.3.2).
- 1 or 2 threads: a bigger CPU cut in the probe (transformers 4.3.2), but about 2.6x slower on a quiet box.
- `Math.min(4, logical CPUs)` on every machine: on a small hyperthreaded machine (for example 4 logical CPUs on 2 cores) it can give more threads than ORT's default.
- An environment knob: no caller asked for one.

## Consequences

- On the 24-CPU test box the micro-eval used about a quarter of the CPU, at the same or better latency. A machine with fewer CPUs starts fewer ORT threads by default, so it saves less.
- A cpuset-limited container on a big host keeps the old thread count: no saving and no regression.
- Users of @xenova/transformers 2.x see no change: that package passes no session options.

## Reconsider when

- ORT changes how it sizes its default pool, or starts to read the affinity mask.
- Batched calls (many texts in one call) become the main load, where more threads can pay off.
- hippo moves off ORT or to a GPU execution provider.
