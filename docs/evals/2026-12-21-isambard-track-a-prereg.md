# Pre-registration: Track A, local-model rule extraction for hippo-memory

Frozen 21 Dec 2026, after five review rounds. It is published with Amendment 1 (`main/AMENDMENT.md`) as one commit in a public repo, before any main-run job is submitted. The results cite the repo URL, the full commit sha and the sha256 of this file.

This work uses the Isambard-AI AIRR service (AIRR Gateway project 0261-0583-2412-1), awarded by UKRI through the AI Research Resource programme.

## Question

hippo-memory saves the lasting rules a person states to a coding agent. At session end, its follow-up step sends the person's last 20 turns to a model, and the model picks the sentences that state a rule. Today that model is `claude-sonnet-5-5` through an API. Can an open model, run locally, pick these rules nearly as well as the API model?

This is a non-inferiority test against the API arm. It can show that a local arm is no worse than the API arm by more than a set margin, on this data. It cannot show that the two are equal or that either is useful in absolute terms, and a failed test does not show that the local arm is worse.

## Data (frozen)

| File | sha256 |
|---|---|
| `items.jsonl` | `584438dcc4b5b1fb0ca58c9047203bdd048c487af45bf1541b6b3b6be582b1a0` |
| `split.json` | `7f1cdb341b24b94857b4861fb36370844b309df8a87ff5bbb8c8aa873e74a0c0` |
| `gold.jsonl` | `29872e27b9a6d1e318b45ead8f40b511068bcffab5e676ea3415faaeb27466e7` |
| `marking-guide.md` | `adba6f6bf12a7071a5b7ae27de2f2a0988de93ad6dcdd74e52b9c4ca182d5abd` |
| `marking/marks-A` (8 files) | `882ddce2bf7d4b0c1a562c82ba4a3dc1e7ded0962d921a65e5bd23ab88a8374e` |
| `marking/marks-B` (8 files) | `8ddd682ad69d53cf1c7a4a63ed6a9a9334a02ea81eba265a16fff5524c6b062c` |
| `marking/marks-C` (8 files) | `e86549807dd4fe39265661fcda4ac588acb59070b8db2cbcc69f920472300854` |

A folder hash is the sha256 of one line per file, in file-name order: the file's sha256, a space, `*`, the file name, and LF. Git Bash's `sha256sum $(ls | sort) | sha256sum`, run inside the folder, prints it. `score.py` checks five of these rows on every run: `items.jsonl`, `gold.jsonl` and the three marks folders. It does not read `split.json` or `marking-guide.md`; the split comes from `items.jsonl`.

- Items are hippo's follow-up windows, built from one developer's own Claude Code sessions. They hold scrubbed sentences only; no raw transcript leaves the developer's PC. `README.md` gives the build.
- The test split holds 137 items from 61 sessions. The calibration split (53 items) served the marking guide and the pilot.
- **Scored set.** The runner turns each item into a session file, and hippo builds the model prompt from that file. A preflight on 21 Dec 2026 ran the pilot runner (`pilot_run.mjs`) and hippo-memory 3.26.0 against the stand-in endpoint `pilot/test/mock_llm.py` on all 137 test items, and compared each prompt hippo sent with the item's frozen `prompt`. 133 were equal. In 4 items (`7ed706b0a62a-t11`, `951202410fd0-t15`, `9e70cc586063-t284`, `ccdc85e6f10a-t25`), hippo's sentence reader dropped 1 to 6 sentences of one message from the runner's session file. The verdict scores the other **133 items from 60 sessions: 3,169 sentences, 164 gold rule sentences**. Every arm still runs all 137 items. On the calibration split, which gives no verdict, the main runner's check finds 2 such items (`026e56fdb0e3-t76`, `1ae28c6a3a1b-t27`; Amendment 1), and `score.py` excludes them too.
- hippo drops any picked sentence that ends with `?`. 20 of the 164 gold sentences end with `?`, so no arm can recall more than 0.878. 1,499 of the 3,169 sentences end with `?`.
- Gold: three markers marked every sentence with one guide. A = Opus 5.5 sub-agents, B = Codex `gpt-6.3-astra`, C = Neon `gemini-4-hydrogen-xhigh`. A and B disagreed on 194 sentences over both splits. The vote rule (C, blind to A and B, settles each by 2 of 3) was chosen after the 194 count was known and before C marked anything (`tiebreak.py`; README, "Settling the disputes"). `gold.jsonl` equals the 2-of-3 majority of the three marks folders, item for item (checked 21 Dec 2026).
- The gold is a consensus of models, not the developer's own labels. A result says how well an arm agrees with that consensus.

### Which models saw test content

| Model | What it saw | Why |
|---|---|---|
| Claude models (the developer's agent) | the original sessions | normal work, before this study |
| `claude-sonnet-5-5` (API arm) | possibly the original sessions, if hippo's live follow-up step ran on them | normal use of hippo; those outputs are not used here |
| Opus 5.5, Codex `gpt-6.3-astra`, Neon `gemini-4-hydrogen-xhigh` | every test sentence, in marking batches | to mark gold |
| `Qwen/Qwen3-8B` | 20 calibration items, no test item | pilot job 9759939 |
| `Qwen/Qwen3-32B`, `mistralai/Mistral-Small-3.2-24B-Instruct-2506` | nothing | none |

The 21 Dec preflight sent test prompts only to a local regex stand-in, not to any model.

## Arms

Every arm runs one runner and hippo-memory 3.26.0's real `hippo capture` on each item, in a fresh store. Only the model behind the follow-up step changes. The hippo package is the npm tarball with sha256 `ac367fc1ace88942940b9157d14962e7d467240d1aea47c45258469031da389a`.

| Arm | Model and revision | Where |
|---|---|---|
| Q8 | `Qwen/Qwen3-8B` @ `b968826d9c46dd6066d109eabc6255188de91218` | Isambard, 1 GH200 |
| Q32 | `Qwen/Qwen3-32B` @ `9216db5781bf21249d130ec9da846c4624c16137` | Isambard, 1 GH200 |
| M24 | `mistralai/Mistral-Small-3.2-24B-Instruct-2506` @ `95a6d26c4bfb886c58daf9d3f7332c857cb27b43` | Isambard, 1 GH200 |
| API | `claude-sonnet-5-5`, hippo's default path | developer PC |

- Open models run on vLLM 0.15.1, bf16, as the pilot job serves them: `vllm serve <model> --revision <rev> --tokenizer-revision <rev> --max-model-len 32768 --override-generation-config '{"temperature": 0}' --default-chat-template-kwargs '{"enable_thinking": false}'`. The job stops if a probe reply holds `<think>` (`pilot/pilot.sbatch`). hippo's OpenAI-compatible endpoint setting points at the server.
- hippo caps the reply at 4,096 tokens and makes one call per item with a 20 s limit and no retry, for every arm (`follow-up.ts`). The runner sends items one at a time, in file order. The longest scored prompt is 5,038 UTF-8 bytes. In the pilot, Qwen3-8B used at most 0.34 tokens per prompt byte.
- The API arm uses hippo's own call with no change. hippo sends no temperature, so the API uses its own default, as in normal use. The local servers fix temperature at 0, because an open model's default can differ by model. The comparison is between whole configurations, not model weights alone.
- One runner script serves every arm. It is the pilot runner with a `session_sha256` per row and no per-item counts in its progress line. Its sha256 goes into an amendment, with the preflight result for that runner, before any arm runs.
- Each run file records the model and the hippo version. Each row records the item id, the sha256 of the session file the runner gave hippo, a failure kind, and the stored rules. The runner sets the kind from hippo's log, as `pilot_run.mjs` does: `timeout` when hippo logs that the call passed 20 s or the runner stops a hung capture; `parse_failure` when hippo logs that the reply held no readable list of picks (a refusal, and a reply cut before its list closes, land here); `call_failure` for any other logged skip; `none` when the capture exits 0 with no logged skip. A capture that exits nonzero or is killed, with no logged skip and no timeout, is a runner error, not a failure kind.
- `score.py` refuses a run file that names another model or hippo version, that misses, repeats or adds an item, that holds any other failure kind, that holds a runner error, or that holds rules on a failed item. It also refuses a run file that the runner did not record as clean and finished (`pass` and `done` true, embeddings off, no embedder file, the frozen `items.jsonl`), or that has a row with no sha256 session digest. It refuses to compare two runs whose session files differ for any scored item, and it compares main runs only, never the preflight's run file.
- Word patterns alone (hippo with no model) are not an arm. They store rules in a different form, so the sentence scorer cannot judge them fairly.
- Llama 3.3 70B is not an arm. Its weights need a manual licence approval and an access token on the cluster.

## Measures

The unit is a sentence: (item, message, sentence). The scored saves are the rows hippo's model lane stores: rows tagged `follow-up` without `captured`. hippo tags each model rule `follow-up` only (`rulesOf`), its word-pattern lane always adds `captured`, and it drops a pattern copy of any sentence a model rule holds (`withFollowUpRules`). In the preflight, the 137 stores held 18 model rows, all `follow-up` without `captured`, and no stand-in pick was stored only as a `captured` row.

hippo stores each rule as one message's picked sentences joined, with questions dropped, and with a lead label and the closing marks trimmed. `score.py` maps each stored rule back to its sentences. hippo makes at most one rule per message, so `score.py` gives each rule its own message (a matching). Copies of one text then cannot change a count, because every copy of a repeated text has the same gold status in the registered gold, strict and loose. In outside, one of the 210 repeated texts differs.

- **Recall** (primary): gold sentences that a stored rule covers, divided by all gold sentences.
- **Precision** (primary): covered gold sentences, divided by all covered sentences plus rules that map to no sentence. A rule that maps to no sentence counts as one false save.
- A ratio with a zero denominator counts as 0, in point values and in bootstrap draws.
- Secondary: F1, computed as 2·TP / (gold + TP + FP); non-gold sentences saved per item (an unmatched rule counts as one); failed items by kind; input and output tokens from hippo's usage line (a row with no usage line records none, so token totals count observed usage only); seconds per item, as the runner's wall time for one `hippo capture`; GPU hours, as the job's elapsed time times its GPUs (`sacct`).
- A failed item gives no rules, as in normal use.
- Intervals: 10,000 bootstrap draws of whole sessions (seed 20261221), because the items of one session share a person and a project. Each draw sums sentences over its items. Differences between arms use the same draws, paired by session. Intervals are percentile intervals; a lower bound at level q is the draw at index ⌊q·10,000⌋ of the sorted draws (index 0 first). A two-sided 95% interval runs from draw 250 to draw 9,749, and the output gives its width from the unrounded ends.
- **What the intervals mean.** They show how a result moves with the mix of this developer's 60 sessions. They give no error rate for other people's sessions, or for session types these 60 do not hold.

## Verdict rule

The verdict applies only if the API arm works. It works when at most 5% of its scored items fail, and the two-sided 95% interval of (API F1 − save-everything F1) lies above 0. Save-everything means saving every non-question sentence. All floor comparisons use the same bootstrap draws as the arms. If the API arm does not work, no local arm gets a verdict.

A local arm **clears the bar** when both of these hold:

1. the one-sided lower bound at level 0.05/3 of (arm recall − API recall) is −0.10 or more;
2. the one-sided lower bound at level 0.05/3 of (arm precision − API precision) is −0.10 or more.

- The verdict uses the 133 scored test items and the registered gold only. Every other gold set gives a sensitivity read, never a verdict.
- The three comparisons use one API run file. Each output prints its sha256, and the three must match.
- The 0.05/3 level is a nominal level that splits the error rate over the three local arms. An arm must pass both measures, so the two measures need no further split.
- The check uses the unrounded bounds, with a tolerance of 1e-9 for floating-point error at the margin. The output prints the unrounded bounds.
- Each arm gets one of three results: clears the bar, not shown, or no verdict. No sentence may say a local arm "matches" or "is as good as" the API path. A clearance is stated as "on the registered gold, the local arm cleared the non-inferiority margin of 0.10 for both recall and precision", beside both signed differences and their decision bounds. The test is one-sided: an arm can clear while it is far above the API arm on one measure.
- The margin, 0.10 on both measures, is a convention fixed before any test output exists. No data and no user study set it, and the results make no claim about what a user would notice.
- There is no power analysis. The results give every interval and its width, and add no judgement on top.

## Sensitivity

Every number is also reported on three other gold sets for the 133 scored items:

- strict: sentences both A and B marked (156);
- loose: sentences A or B marked (265);
- outside: sentences both B and C marked (94). Neither marker comes from the API arm's model family. Outside is also stricter: of the 156 strict sentences, it keeps 88.

These reads go in one table beside the verdict, with the same unrounded bounds and the API gate, and carry no verdict.

## Code (frozen 21 Dec 2026)

Run the checks with `python -I test_score.py` and `python -I test_verdict.py`; both read the final file names only.

| File | sha256 |
|---|---|
| `score.py` | `69a4db6bf22505bc4d9c796602c12cb4f26d0645d6c4dabdc4c5aa23756736b8` |
| `agreement.py` (marks loader for `score.py`) | `85d6fa7c108ebcaaf6d72c6c6bf54d7c0d6adce19226bbe95925c404cca3c70c` |
| `test_score.py` (rule mapping, run checks) | `ee4ec401eb0fd0704a70a35e2a4d919933aa23d5bdc8e1dcfc3c4b4912bda338` |
| `test_verdict.py` (verdict on the real test split, synthetic runs, replay from released counts) | `7ff576b1bad725c14721e7aeaf584f9e072f87c89a71c15b9b241cc83a57c548` |

### Build and preflight (frozen)

| File | sha256 |
|---|---|
| `build-items.mjs` | `fad43362c82a2f3af2e387b7754e2c4df950750675c90aab6e2ebf278ac7a01d` |
| `privacy.mjs` | `cf8eb8c7156e50107089fc73f92eb8dcf4988883046125279cd35df8b5427a54` |
| `check-privacy.mjs` | `5b130ee004ccbe3281cd9bfde4891581690578c30b9d782e1ad3f1339e809abf` |
| `privacy-names.sha256` | `c62e9fc37e80b46f31adc29dc44e18fcd22d41aeae405e7ff1536b9e79ac8de2` |
| `hippo-local-exports.patch` | `d9e7f06f89a9b24c174274b9e1423ff71b9eb5b973d5b3aa5d4d656ac29774c5` |
| `make-batches.py` | `504554e018f9d360adb3e0bdeb9a7eca34bae7b8060bd2467574e6eecbcd0e1b` |
| `run-codex-marker.sh` | `561f3c124ee5d76e03acf1669062f32bed66ec698d26190bca78b9fd6100446f` |
| `run-neon-marker.sh` | `0059d6126189a4afb7777c914b3e4a339ca64479d84f477daf43888af314424a` |
| `tiebreak.py` | `97696876143b9d82f257487197cd555d9df4881b3c1bee14cdd9412b67fb05ea` |
| `merge-gold.py` | `307fee88bda020568518f8c1e6307e6db92f3b6530f988cabbcbea7d651b5b42` |
| `../pilot/pilot_run.mjs` | `625bbd17b726f0612b4a6612bbea024293828bd9251816dfd4010a65867b7498` |
| `../pilot/test/mock_llm.py` | `38bdbf5804b800887105289d1c0e5101a17f5e7396a5943b9f03f4207774c244` |
| `../pilot/pilot.sbatch` | `8dcc08ee55c7cac29d1abf694470c05dc1d8656114f3a8b88ff427161103feb8` |

## Order and changes

1. Before any arm runs, the main runner repeats the preflight on all 137 test items, with the pinned hippo tarball. It must find the same 133 equal prompts. Amendment 1 records this run on the developer PC, before publication. Each job, and the API arm on the PC, repeats it as its first step. A job runs after submission, so a different result there is never an amendment: the job stops before any model runs, the record keeps its preflight file, it is a reported deviation, and Order 4 gives that arm no verdict.
2. All four arms run before anyone reads any arm's test output. Reading output means opening a run file, a store, a capture log, or any per-item count. Job state, wall time, GPU use and the runner's item counter are not output. An arm reported as not run counts as done for this rule.
3. Scoring is 12 calls, one per local arm and gold set: `python -I score.py <arm run> --vs <API run> --gold <gold|strict|loose|outside> --json <out>`. Each output is released. The four calls for one arm read one run file, and all 12 read one API run file: before release, each arm's `runSha256` must agree across its four outputs, and `vs.runSha256` across all 12. A local arm with no usable run file gets an "unavailable" line for each gold set. If the API arm has none, each local arm gets standalone reads (`score.py <arm run> --gold <set>`) and every comparison is unavailable.
4. An infrastructure failure reruns the whole arm once, on a new job card, before anyone reads that arm's test output. Slurm decides it, not the outputs: the job state is NODE_FAIL, or the job ended by an administrator, or the vLLM server never answered the job's health check, which happens before any item runs. On the developer PC, the API arm reruns once, whole, only if its run stopped before it wrote all 137 rows. A run file with all rows is final, with its failed items. The record keeps both runs. An arm with a second infrastructure failure is reported as not run, with no verdict. A run that ends with items missing, or with no run file, for any other reason gives that arm no verdict.
5. Any other change is an amendment with a date and a reason. It must be published before the first main-run job is submitted. After that, a change is a reported deviation, never an amendment.

## Known limits

- The intervals are percentile intervals from 60 sessions. They can be too narrow if a few sessions dominate, and they say nothing about session types the 60 do not hold.
- The margin is a convention, not a measured user threshold.
- There is no floor for local arms, so "clears the bar" is a claim relative to the API arm only. Save-everything can clear against a weak enough working API arm. Its point precision is 0.086, and `test_verdict.py` holds a case where it clears against an API arm with precision 0.128. Whether it clears depends on the paired bootstrap bounds, not on a point threshold. The results print every arm's F1 beside the save-everything F1 (0.157).
- Local arms have no failure gate. A failed item saves nothing, so failures on items with no gold can raise precision. The results give each arm's failures by kind beside its verdict.
- The 4 excluded items hold 17 gold sentences. The scored set loses whatever kind of text hippo's reader drops from a rebuilt session file.
- No arm can recall the 20 gold sentences that end with `?`. This caps recall at 0.878 for every arm. On the 144 reachable gold sentences, the 0.10 recall margin is 0.114.
- Each item runs once per arm. The intervals hold the observed run of every arm, its serving path and its request order, and leave out run-to-run noise.
- The unit is the sentence. Two arms can tie on sentences and differ on whole instructions, for example when one arm keeps a rule's condition and the other drops it.
- hippo's usage line names the model it asked for. The runner also records the model name each reply returns (`reply_models`), and the release gives those counts. A change behind an unchanged returned name, such as a new backend revision, does not show. The run date is kept.
- The preflight checks the OpenAI-compatible endpoint route, with a stand-in. The API arm's Anthropic request is not compared with the frozen prompt.
- `score.py` checks model names, not model revisions. The job cards pin revisions through vLLM's `--revision`.
- Codex marked with hooks off. The Opus sub-agents and Neon have no matching record, so stored hippo rules may have reached their context.

## Population limits

One developer made every session. Of the 133 scored items, hippo holds 49, suiren 25, claude-setup 21, alphanova 17 and seven other projects 21. The privacy rules removed 52 whole windows (names, profile links, a phone number, a postal address), and hippo's scrubber masked emails, secrets and home paths. The build tiles each session back from its real end in steps of 20 turns, so a session's last window ends at the real end unless the privacy rules removed it. These limits apply to every arm alike, but they limit what the result says about other people's sessions.

## Release

Item ids, per-item counts and failure kinds, tokens, seconds, `score.py` output for every arm and gold set, the returned model-name counts, and the job records. With no text, per item: its source-session hash (`sessionHash` in `items.jsonl`, the bootstrap group, shared by the windows of one session); each run row's `session_sha256` (the digest of the rebuilt session file, one per window); each arm's unmatched-rule count and failure kind; and its saved, gold and non-question (message, sentence) ids for every gold set. `score.py`'s `perItem` output holds the per-item counts and the session hash, and `test_verdict.py` replays the unrounded decision bounds from them alone. A reader can re-run the bootstrap and the verdict from numbers. Item text and stored rule text come from the developer's private sessions. They are released only if the developer approves a scrubbed release. Results name the AIRR programme.
