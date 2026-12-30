# Eval index

Every measurement hippo publishes, and the document that produced it. Pre-registrations
are kept next to their results so you can check what was promised before the numbers
existed. Protocol for writing a new one: [AUTHORING.md](AUTHORING.md).

Grep this file for a metric or a feature name to find the doc that owns it.

## The numbers we quote publicly

These are the claims that appear in the README, on hippo-memory.com, or in release
notes. Each links to the document that holds the method, the intervals and the limits.

| Claim | Number | Source |
|---|---|---|
| Z0 round 3, 29 repositories, Claude Code with hippo against built-in memory alone, repeat-mistake rate on the first apply | -14.9 points [-24.3, -5.5], adjusted p 0.006; 0.116 against 0.265, 0.839 with no memory; cost ratio 1.006 [0.964, 1.049]; hippo against sham hippo 0.009 [-0.052, 0.070] | [2026-11-08-z0-round3-result.md](2026-11-08-z0-round3-result.md) |
| Z0 round 5, 29 repositories, Sonnet 5.5, repeat-mistake rate the first time a taught lesson applies | 0.109 with hippo against 0.830 with built-in memory alone; 0.126 with hand-written perfect rules in `CLAUDE.md`; the "No:" label +0.333 [0.234, 0.432]; hippo against a plain memory -0.040 [-0.096, 0.016], no win | [2026-12-20-z0-round5-result.md](2026-12-20-z0-round5-result.md) |
| Z0 round 6, 29 repositories, Opus 5.5, hippo against hippo with saving off, repeat-mistake rate the first time a taught lesson applies | 0.155 against 0.284 (model means); registered paired test over repository means -0.141 [-0.206, -0.076], p 0.0001; with built-in memory off, 19 of 47 against 37 of 47 | [2026-12-24-z0-round6-result.md](2026-12-24-z0-round6-result.md) |
| Frontier Memory v1.2, 11 of its 15 tasks, 3 tries each, Claude Code on Opus 5.5 at max effort | 18 of 33 tries solved with a memory hippo built from 800 past sessions, 1 of 33 with no memory; the bar of 34 of 45 was missed | [2026-12-25-frontier-memory-result.md](2026-12-25-frontier-memory-result.md) |
| LongMemEval-S, `hippo recall` on a default install, per-question haystack, R@5 | 85.6% inside the 4,000-token default budget, 87.6% with MiniLM; 96.8% and 97.4% with the budget lifted, which returns every candidate | [2026-09-28-recall-cli-longmemeval-result.md](2026-09-28-recall-cli-longmemeval-result.md) |
| LongMemEval-S, the benchmark scripts (not `hippo recall`), per-question haystack, R@5 | 98.0% free local MiniLM (best of five settings; the June build gave 98.6), 99.8% voyage-3-large (June, not re-run) | [2026-09-23-longmemeval-reproduction.md](2026-09-23-longmemeval-reproduction.md), [2026-06-09-longmemeval-per-haystack-dual.md](2026-06-09-longmemeval-per-haystack-dual.md) |
| Decay against decay switched off, synthetic E1 test of 20 sessions, currentR5 | -0.7 pp [-1.4, 0.1], no measurable effect | [2026-09-23-mechanism-audit-round2-result.md](2026-09-23-mechanism-audit-round2-result.md) |
| Sleep, slept against never-slept store, LongMemEval hit@5, text-credit scorer | -3.6 pp [-5.8, -1.4] | [2026-09-23-mechanism-audit-round2-result.md](2026-09-23-mechanism-audit-round2-result.md) |
| LongMemEval-S, one unified store of 19,195 sessions, R@5 | 47.2% MiniLM, 56.4% voyage-3-large (June) | [2026-06-09-longmemeval-per-haystack-dual.md](2026-06-09-longmemeval-per-haystack-dual.md) |
| Jev reranker, R@1 on a private 300-query developer store | 0.2600 base, 0.4133 cross-encoder, 0.6167 Jev | [2026-09-19-jev-reranker.md](2026-09-19-jev-reranker.md) |
| LoCoMo evidence R@5, overall, n=1,982 | 0.363 | [../../benchmarks/LOCOMO_INVESTIGATION.md](../../benchmarks/LOCOMO_INVESTIGATION.md) |

**Read the Jev doc before quoting it.** The ranking win is real and replicated on two
corpora. The answer-rate win was **not** shown: three graded tests all tied against the
free local cross-encoder, and those three share one 150-question set. The defensible
claim is a shorter context, not a better answer.

## By campaign, newest first

### Frontier Memory (2026-12)

| Doc | What it settles |
|---|---|
| [2026-12-25-frontier-memory-result.md](2026-12-25-frontier-memory-result.md) | Result: 18 of 33 tries solved with hippo's memory against 1 of 33 with none; level with the published plain SQL search, behind RLM; the misses are user preferences |

### Q3b, one recall ranker (2026-10)

| Doc | What it settles |
|---|---|
| [2026-10-04-q3b-ranker-floor-prereg.md](2026-10-04-q3b-ranker-floor-prereg.md) | Pre-registration: which of the CLI, HTTP and MCP ranking cores the single recall entry point keeps, on the micro fixtures plus a 1,600-row window fixture; a retrieval-floor check, not a success measure |

### Track Z, zero-touch memory (2026-09)

| Doc | What it settles |
|---|---|
| [2026-09-26-z1-prompt-recall-prereg.md](2026-09-26-z1-prompt-recall-prereg.md) | Pre-registration: does gating the prompt hook's backfill on the prompt raise overlap with later failures, replayed on the frozen SI0 corpus |
| [2026-09-26-z1-prompt-recall-result.md](2026-09-26-z1-prompt-recall-result.md) | Result: FAIL; overlap flat (0.0545 both arms), tokens down (847 to 533), p95 over 0.28 s; ships off by default |
| [2026-10-03-z0-analyzer.md](2026-10-03-z0-analyzer.md) | The Z0 analyzer: CLI, the `z0-record/1` contract, filter order, blind mode, and the readings where the Z0 prereg is silent |
| [2026-10-18-z0-round2-prereg.md](2026-10-18-z0-round2-prereg.md) | Pre-registration of Z0 round 2: scope, dev rounds, sizing, and the amendments before each read |
| [2026-11-01-z0-round2-result.md](2026-11-01-z0-round2-result.md) | Result: no extra cost (H3 0.999 [0.962, 1.037]), H4 passes at 1.054 [1.016, 1.093], H1 inconclusive at -8.9 points [-18.5, +0.7] |
| [2026-11-02-z0-round3-prereg.md](2026-11-02-z0-round3-prereg.md) | Pre-registration of Z0 round 3: more repositories, the sham arm, sizing, and Amendments A to E |
| [2026-11-08-z0-round3-result.md](2026-11-08-z0-round3-result.md) | Result: H1 a small win at -14.9 points [-24.3, -5.5], no extra cost (H3 1.006 [0.964, 1.049]), H4 passes, every gate passes; hippo against sham hippo 0.009 [-0.052, 0.070], so the lessons are not shown to cause it |
| [2026-12-10-z0-round5-prereg.md](2026-12-10-z0-round5-prereg.md) | Pre-registration of Z0 round 5: hippo against a plain `CLAUDE.md` memory, and the "No:" label and the channel of a stated rule (the frozen copy; Amendments A to J are in the result) |
| [2026-12-20-z0-round5-result.md](2026-12-20-z0-round5-result.md) | Result: A1 a win (a plain memory against built-in memory, -0.681 [-0.804, -0.558]), A2 no win (hippo matches the plain memory, -0.040 [-0.096, 0.016]), B1 a win (the "No:" label +0.333 [0.234, 0.432]), every gate passes; Opus cells descriptive |
| [2026-12-22-z0-round6-prereg.md](2026-12-22-z0-round6-prereg.md) | Pre-registration of Z0 round 6: does saving the corrections cause the gain on Opus, against a control whose store is not empty (frozen text and amendments) |
| [2026-12-24-z0-round6-result.md](2026-12-24-z0-round6-result.md) | Result: saving lowers repeats on Opus, -0.141 [-0.206, -0.076], 3 seeds; -0.375 [-0.539, -0.211] with built-in memory off, 1 seed, secondary; every gate passes |
| [2026-12-24-z0-round7-prereg.md](2026-12-24-z0-round7-prereg.md) | Pre-registration of Z0 round 7: seven setups on Opus 5.5 in one run, with both controls (frozen text and amendments) |
| [2026-12-30-z0-round7-result.md](2026-12-30-z0-round7-result.md) | Result: hippo with saving on against off -5.6 points [-14.1, 3.0], undecided; with round 6 -10.2 [-16.0, -4.3], a sum chosen after the read; a plain file that keeps every message had the fewest repeats; every gate passes |
| [2026-12-22-open-model-round2-prereg.md](2026-12-22-open-model-round2-prereg.md) | Pre-registration of the open-model comparison, round 2: three memory systems, each against its own control; not read yet |

### Mechanism audit (2026-09)

| Doc | What it settles |
|---|---|
| [2026-09-23-mechanism-audit-prereg.md](2026-09-23-mechanism-audit-prereg.md) | Pre-registration: which lifecycle mechanisms help retrieval (physics, decay default, outcome feedback, strengthening, sleep), each against its own off switch |
| [2026-09-23-mechanism-audit-result.md](2026-09-23-mechanism-audit-result.md) | Result: physics and the 7-day decay default hurt; on E1, outcome feedback, strengthening, 365 days and the full lifecycle help; sleep's merge falls below the 3 pp floor; the E1 gap to plain BM25 depends on how the generator dates lookalike memories; independent critique included |
| [2026-09-23-mechanism-audit-round2-prereg.md](2026-09-23-mechanism-audit-round2-prereg.md) | Pre-registration, round 2: replication from the released code, the recency factor, decay and the outcome nudge alone, lookalikes inside v1's window, physics against cosine-only on session and per-turn stores; exact-tag LongMemEval scoring |
| [2026-09-24-mechanism-audit-round2-amendment-1.md](2026-09-24-mechanism-audit-round2-amendment-1.md) | Amendment: a second decay-default registration reused round 2's seeds 41-60 before the critique; R2b and R2d transfer from it, R2a and R2c move to seeds 101-120, the 365-day half-life and physics-off defaults are gated at npm release until the independent critique signs off |
| [2026-09-23-mechanism-audit-round2-result.md](2026-09-23-mechanism-audit-round2-result.md) | Result, round 2: round 1 replicates exactly; physics hurts under both scorers and ranks like cosine-only; the search recency factor hurts; sleep costs 3.6 pp hit@5 when credit goes only for text a memory holds; the outcome nudge alone carries the trap win; decay shows no effect on E1; R4 has no verdict (gate failed); independent critique included |

### Reranking (2026-09)

| Doc | What it settles |
|---|---|
| [2026-09-19-jev-reranker.md](2026-09-19-jev-reranker.md) | Jev reranker: what was measured, what it costs, what it does not do |

### Learned components, LC2 (2026-08)

| Doc | Title |
|---|---|
| [2026-08-09-lc2-memory-value-prereg.md](2026-08-09-lc2-memory-value-prereg.md) | Pre-registration: LC2 memory-value eval protocol + E2 acceptance bars |
| [2026-08-09-lc2-memory-value-result.md](2026-08-09-lc2-memory-value-result.md) | LC2-E1 baseline results: memory-value retention on LongMemEval-S (cleaned) |
| [2026-08-10-lc2-e2-fit-prereg.md](2026-08-10-lc2-e2-fit-prereg.md) | LC2-E2 pre-registration: linear memory-value fitter |
| [2026-08-10-lc2-e2-fit-result.md](2026-08-10-lc2-e2-fit-result.md) | LC2-E2 result: learned linear memory-value weights BEAT recency on held-out |
| [2026-08-10-lc2-e3-wiring-prereg.md](2026-08-10-lc2-e3-wiring-prereg.md) | LC2-E3 Wiring, pre-registered gates (LOCKED) |
| [2026-08-10-lc2-e3-wiring-result.md](2026-08-10-lc2-e3-wiring-result.md) | LC2-E3 Wiring, result (ALL GATES GREEN) |

### Retrieval and embeddings (2026-06 to 2026-07)

| Doc | Title |
|---|---|
| [2026-07-18-global-row-embeddings-result.md](2026-07-18-global-row-embeddings-result.md) | Global-row embeddings (v1.27.0), result |
| [2026-07-18-s5-path-overlap-result.md](2026-07-18-s5-path-overlap-result.md) | S5 path-overlap tuning, measurement and decision record |
| [2026-06-09-longmemeval-per-haystack-dual.md](2026-06-09-longmemeval-per-haystack-dual.md) | LongMemEval-S retrieval: per-haystack dual-embedder measurement + global-pool correction |
| [2026-06-09-lifecycle-stress-eval-prereg.md](2026-06-09-lifecycle-stress-eval-prereg.md) | Lifecycle Stress Eval (first slice), pre-registration |
| [2026-06-09-lifecycle-stress-eval-result.md](2026-06-09-lifecycle-stress-eval-result.md) | Lifecycle Stress Eval (first slice), result |
| [2026-06-10-dag-consolidation-slice1-result.md](2026-06-10-dag-consolidation-slice1-result.md) | DAG consolidation hierarchy, first slice (MEASURED-FALSE) |

### Graph and cross-object recall (2026-06)

| Doc | Title |
|---|---|
| [2026-06-02-l1-graph-stream-prereg.md](2026-06-02-l1-graph-stream-prereg.md) | L1 graph-retrieval stream, pre-registration |
| [2026-06-02-l1-graph-stream-result.md](2026-06-02-l1-graph-stream-result.md) | L1 graph-retrieval stream, result |
| [2026-06-02-e3-cross-object-precision.md](2026-06-02-e3-cross-object-precision.md) | E3.1 cross-object `references` precision (DESCRIPTIVE) |
| [2026-06-02-e3.2-multihop-result.md](2026-06-02-e3.2-multihop-result.md) | E3.2 multi-hop graph recall (DESCRIPTIVE) |
| [2026-06-02-e3-sleep-enqueue-hook-result.md](2026-06-02-e3-sleep-enqueue-hook-result.md) | E3 sleep enqueue-hook (DESCRIPTIVE) |
| [2026-06-02-graph-observability-result.md](2026-06-02-graph-observability-result.md) | Graph observability and visualization |

### The R@5 campaign, tracks 1 to 9 (2026-05)

Nine tracks chasing one LongMemEval R@5 target. Each track has a pre-registration and a
result; read them as a pair.

| Track | Prereg | Result |
|---|---|---|
| 1, hybrid tuning | [prereg](2026-05-11-r5-track1-tuning-prereg.md) | [result](2026-05-11-r5-track1-tuning-result.md) |
| 2, cross-encoder and sub-agent rerank | [prereg](2026-05-11-r5-track2-cross-encoder-prereg.md) | [result](2026-05-11-r5-track2-cross-encoder-result.md) |
| 3, F10 richer ingest | [prereg](2026-05-11-r5-track3-richer-ingest-prereg.md) | [result](2026-05-11-r5-track3-richer-ingest-result.md) |
| 4, F11 embedding upgrade | [prereg](2026-05-11-r5-track4-embedding-upgrade-prereg.md) | [result](2026-05-11-r5-track4-embedding-upgrade-result.md) |
| 5, F12 e5-large + top-100 | [prereg](2026-05-11-r5-track5-e5-large-top100-prereg.md) | [result](2026-05-11-r5-track5-e5-large-top100-result.md) |
| 6, F13 chunk per turn | [prereg](2026-05-12-r5-track6-chunk-per-turn-prereg.md) | [result](2026-05-12-r5-track6-chunk-per-turn-result.md) |
| 7, F14 F13 pipeline on the `_s` split | [prereg](2026-05-12-r5-track7-s-split-prereg.md) | [result](2026-05-12-r5-track7-s-split-result.md) |
| 8, F15 sub-agent rerank on F14 top-100 | [prereg](2026-05-12-r5-track8-subagent-rerank-prereg.md) | [result](2026-05-12-r5-track8-subagent-rerank-result.md) |
| 9, F16 multilingual-e5-large chunked turn | [prereg](2026-05-14-r5-track9-f16-e5-large-chunked-prereg.md) | [result](2026-05-14-r5-track9-f16-e5-large-chunked-result.md) |
| F9, hybrid RRF parity | [prereg](2026-05-20-f9-hybrid-rrf-prereg.md) | [result](2026-05-20-f9-hybrid-rrf-result.md), [dry run](2026-05-20-f9-dry-run.md) |
| F6, reranker hardening | [prereg](2026-05-10-f6-reranker-prereg.md) | [result](2026-05-10-f6-reranker-result.md) |

### Goal stack, calibration and the v1.7 to v1.9 retractions (2026-05)

This run is kept in full because it includes a retraction. A claim was published, then
measured properly, then withdrawn. The inventories are the audit trail.

| Doc | Title |
|---|---|
| [2026-05-07-v1.7.5-claim-inventory.md](2026-05-07-v1.7.5-claim-inventory.md) | v1.7.5 Goal-Stack Claim Inventory |
| [2026-05-07-v1.7.5-goal-stack-eval-prereg.md](2026-05-07-v1.7.5-goal-stack-eval-prereg.md) | v1.7.5 Goal-Stack Eval, pre-registration |
| [2026-05-07-v1.7.5-goal-stack-eval-result.md](2026-05-07-v1.7.5-goal-stack-eval-result.md) | v1.7.5 Goal-Stack Eval, result |
| [2026-05-09-v1.7.6-calibration-result.md](2026-05-09-v1.7.6-calibration-result.md) | v1.7.6 Calibration, result |
| [2026-05-09-v1.7.7-claim-inventory.md](2026-05-09-v1.7.7-claim-inventory.md) | v1.7.7 Goal-Stack Claim Inventory |
| [2026-05-09-v1.7.7-goal-stack-eval-prereg.md](2026-05-09-v1.7.7-goal-stack-eval-prereg.md) | v1.7.7 Goal-Stack Eval, pre-registration |
| [2026-05-09-v1.7.7-goal-stack-eval-result.md](2026-05-09-v1.7.7-goal-stack-eval-result.md) | v1.7.7 Goal-Stack Eval, result |
| [2026-05-09-v1.7.9-retraction-inventory.md](2026-05-09-v1.7.9-retraction-inventory.md) | v1.7.9 minus-10pp Retraction Claim Inventory |
| [2026-05-09-v1.9-pre-commitment-retraction.md](2026-05-09-v1.9-pre-commitment-retraction.md) | v1.8 prereg "v1.9 LongMemEval Cross-Validation" pre-commitment, RETRACTED |

### Adversarial categories (2026-05)

| Doc | Title |
|---|---|
| [2026-05-09-v1.8.0-adversarial-eval-prereg.md](2026-05-09-v1.8.0-adversarial-eval-prereg.md) | v1.8.0 Adversarial-Categories Eval, pre-registration |
| [2026-05-09-v1.8.0-adversarial-eval-result.md](2026-05-09-v1.8.0-adversarial-eval-result.md) | v1.8.0 Adversarial-Categories Eval, result (descriptive) |
| [2026-05-09-v1.8.0-category-authoring-iteration-log.md](2026-05-09-v1.8.0-category-authoring-iteration-log.md) | v1.8.0 Category Authoring Iteration Log |
| [2026-05-09-v1.8.0-claim-inventory.md](2026-05-09-v1.8.0-claim-inventory.md) | v1.8.0 Claim Inventory + Retraction-Compliance Check |
| [2026-05-09-v1.8.0-jaccard-verification.txt](2026-05-09-v1.8.0-jaccard-verification.txt) | Jaccard overlap verification, raw output |

### Site and release checks (2026-05)

| Doc | Title |
|---|---|
| [2026-05-24-card4-dryrun.md](2026-05-24-card4-dryrun.md) | Card 4 dry run |
| [2026-05-24-card4-dryrun-result.json](2026-05-24-card4-dryrun-result.json) | Card 4 dry run, raw result |
| [2026-05-24-card4-20seed-result.json](2026-05-24-card4-20seed-result.json) | Card 4, 20 seeds, raw result |
| [2026-05-24-e5-lighthouse-report.md](2026-05-24-e5-lighthouse-report.md) | E5 Lighthouse audit report |
| [2026-05-24-e5-lighthouse.json](https://github.com/kitfunso/hippo-memory/blob/dca614abdcdf2b515f7d8aa4b2daf19518314297/docs/evals/2026-05-24-e5-lighthouse.json) | E5 Lighthouse, raw JSON |

## Reproducing a number

The LongMemEval harness, the data and its SHA-256 are in
[`benchmarks/`](../../benchmarks/). Each result document names the command that
regenerates its own table. A document that does not name one is descriptive and is
marked as such in its title.

One document is neither: [2026-09-19-jev-reranker.md](2026-09-19-jev-reranker.md)
measures its ranking table on a private developer store that cannot be redistributed, so
that table cannot be regenerated outside this machine. Its LongMemEval replication can.
