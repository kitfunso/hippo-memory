# Amendment 1 to the Track A prereg: embeddings off, the runner, the preflight, bundle hashes

21 Dec 2026. Publish it with `prereg.md` in one commit, before any main-run job is submitted and before any main-run output exists. It does not edit `prereg.md`; it adds to its Arms section and records what its Order step 1 and the runner paragraph ask for. Frozen with the prereg after review round 5 (`prereg-review-5/freeze.md`).

## Change

1. Every arm runs hippo 3.26.0 with `embeddings.enabled: false` in each throwaway store's `config.json`: the three Isambard arms and the PC API arm alike, so the arms stay equal.
   Why: hippo's default embedder is `Xenova/all-MiniLM-L6-v2` with `embeddings.enabled: "auto"` (`src/base/config/config.ts:244`). MiniLM is not a Llama, Qwen or Mistral model, and the award allows those families.
2. The runner sets `HIPPO_MODEL_CACHE` to an empty folder, so no model file can load even if a setting turns embeddings back on. The run fails (`pass: false`) if any `hippo.log` holds a MiniLM or embedding-model line, or the folder holds a file.
3. Each run file records `embeddings: "off"` and `summary.embedder_files`.

## Runner rules

4. The failure kinds are `none`, `parse_failure`, `call_failure` and `timeout`. The runner has no `skipped` kind. `none` means the capture exited 0 with no logged skip. A capture that exits nonzero or is killed, with no logged skip and no timeout, is a runner error: the row gets an `error` key and no failure kind. A row with an `error` key invalidates the whole run, whatever failure kind it records, and the scorer refuses the run (`score.py`, `load_run`).
5. The runner's progress line is the item counter only (`main 12/137`). It prints no kind, rule count, row count, time or item id. A runner error adds the words `runner error` and no error text, because the text can quote a capture log; the text stays in the run file. The one other line is `main: PASS|FAIL -> <run file>`.
6. Every job runs the prompt preflight first (prereg Order 1): `preflight.mjs` starts a local stand-in endpoint that picks the sentences holding always, never or must, runs `main_run.mjs` on all 137 test items against it with the pinned hippo, and checks each request hippo sends. The request body must hold exactly `model`, `max_tokens` and one `user` message, and that message must equal the item's frozen `prompt`. The job stops, before the vLLM environment or server starts, unless every request has that shape and exactly `7ed706b0a62a-t11`, `951202410fd0-t15`, `9e70cc586063-t284` and `ccdc85e6f10a-t25` differ (133 equal, 137 requests). The preflight checks the OpenAI-compatible endpoint route only; the API arm's Anthropic request is not compared. `preflight.json` holds counts, ids and the runner hashes, never prompt text; `result.json` embeds it.
7. `preflight.mjs` is in the bundle digest and `submit-main.sh` copies it. The prereg registers the preflight for the test split only. 2 of the 53 calibration items (`026e56fdb0e3-t76`, `1ae28c6a3a1b-t27`) also get a prompt that differs from the frozen one (`test/test_main.sh` checks this set), so `score.py` excludes them from a calibration read too.
8. The PC API arm runs the same preflight first, with the same pinned tarball installed on the PC, before `api_run.mjs`. It sends nothing to Anthropic:
   `HIPPO_JS=<pinned hippo-memory package folder>/bin/hippo.js RUN_ITEMS=main/items.jsonl PREFLIGHT_WORK=<new folder> PREFLIGHT_OUT=<new file> node main/preflight.mjs`.
   A preflight that gives any other result, on the PC or in a job, comes after submission. It is a reported deviation, never an amendment, and that arm gets no verdict (prereg Order 1 and 4).
9. Run eligibility. The runner sets `pass` true when every item ran with no runner error and with no embedder file or log line. A server that stops answering mid-run does not fail the run: a run file with all rows is final with its failed items (prereg Order 4). The runner records `summary.server_up`, and the job records `server_alive_at_end`, as information only. `score.py` refuses a run file unless `pass` and `done` are true, `embeddings` is `off`, `summary.embedder_files` is 0, `items_sha256` is the frozen hash, and every row has a sha256 `session_sha256`.
10. Each run file records `purpose`: `preflight` for the preflight's own run (`preflight.mjs` sets `RUN_PURPOSE=preflight`), `main` otherwise. `score.py --vs` compares main runs only, so a preflight run file can never stand in for an arm. `main.sbatch` unsets `RUN_PURPOSE` before it starts.
11. A row with no usage line records `input_tokens` and `output_tokens` as null, never 0. The summary sums observed usage only and gives `rows_with_usage`.
12. On the API route, the run file's `runner` hashes also cover `api_run.mjs`.

## Preflight result (pinned tarball, final runner)

Run on this PC on 21 Dec 2026, with the final `main_run.mjs`, `reply_log.mjs` and `preflight.mjs` (hashes below; the preflight's own file records the same three) and hippo-memory 3.26.0 from the tarball whose sha256 is `ac367fc1ace88942940b9157d14962e7d467240d1aea47c45258469031da389a` (read with `sha256sum`). The install folder equals the unpacked tarball file for file (`diff -rq`, 2,046 files) and holds no `@huggingface/transformers`. The stand-in endpoint is the one in `preflight.mjs`; it never reached any model.

- Result: **PASS**. 137 requests, all of the registered shape (`bad_shape` 0), 133 of 137 prompts equal, 4 differ: `7ed706b0a62a-t11`, `951202410fd0-t15`, `9e70cc586063-t284`, `ccdc85e6f10a-t25`. These are the 4 test ids in `score.py` (`EXCLUDED`).
- The runner exited 0 and recorded hippo `3.26.0`, the frozen items sha256 `584438dcc4b5b1fb0ca58c9047203bdd048c487af45bf1541b6b3b6be582b1a0` and `purpose: "preflight"`.
- Stored rules in this run: 18 over the 137 items, all tagged `follow-up` without `captured`; 13 of them sit on the 133 scored items. `python -I score.py <run> --split test` reads 133 items from 60 sessions, 133 `none`, 0 unmatched rules. The round 4 counts (13 of 13 mapped, 18 model rows) are the same two scopes.
- Re-run it on any machine with the command in item 8. It took 149 s here, beside the test suite.
- Each Isambard job repeats it as its first step. A job whose preflight differs does not reach vLLM (item 8).

## Pilot check (job 9759939, bundle `c34a218fdc6d`)

The pilot did not run with embeddings off by setting: its runner wrote a config without an `embeddings` key, so hippo used `"auto"`. MiniLM was almost certainly not loaded, for three reasons I read or reproduced here; I could not read the cluster's `hippo.log` or its `node_modules`:
- `@huggingface/transformers` is an optional peer dependency. `npm install -g` of the pinned tarball (sha256 `ac367fc1...`) into a fresh folder added 1 package and no transformers, onnxruntime or MiniLM file.
- The pilot ran `hippo init --no-embeddings` with `HIPPO_SKIP_EMBEDDER_INSTALL=1`, so init installed nothing.
- hippo's local embedder loads only files already on disk (a local run's error text says remote models are off), so nothing could download MiniLM.

The main run records the check instead of inferring it. Where hippo can reach the embedder (a copy of the pinned package placed beside this PC's global `@huggingface/transformers`), a default-config run did try to load MiniLM, and the runner stops it (test: `test/test_main.sh`, "embedder check"). With the stub model, 53 calibration items stored the same 5 rules with embeddings on and off.

## Runner and bundle hashes

| File | sha256 |
|---|---|
| `main_run.mjs` | `d64b8f2f7eae79b3cc4c4b24aa2956b2f0d5bc29c76c385efa76c519978634e9` |
| `reply_log.mjs` (records each reply and the model name it returns; changes no request) | `a80f6518a741f6d2fb61ad1d5aa27415e202c6f73e5fbfda510aa0e15b7b5f31` |
| `preflight.mjs` | `542d6f8313f3d32666a0718b069256d834688f63cf81546cf42a4356fb372a7e` |
| `api_run.mjs` (the API arm: `main_run.mjs` with no `HIPPO_LLM_*`) | `a1138a67146c2eedf16e994003c27c3fc3f512e5ca6d30931979a07ee82bd5c0` |
| `items.jsonl` (the frozen copy, as in the prereg) | `584438dcc4b5b1fb0ca58c9047203bdd048c487af45bf1541b6b3b6be582b1a0` |
| `main.sbatch` | `b0b6ab431a828e721db30ff9be041f5665ad80fc3f04f24e957bd91024d35324` |
| `arm-q8.sh` | `7bcbcd7b7b3062049b1879369949877451cc5f3689c4867159113dac71c29e7e` |
| `arm-q32.sh` | `300ba0d0cf0b5794e9dd02da5f4f31266ec57d9d29ad9507e1f28d190ec41b71` |
| `arm-m24.sh` | `9f2910f6b145492c2ac81493e244746ed6f9a37cf4b770207027939171df6cab` |
| `make_cards.py` (writes the cards; not in a bundle) | `be32be9a4b7d3f2bb83e49cf66c6b477744266d8de54486f1031e6fac05f5bab` |
| `submit-main.sh` (not in a bundle) | `7bd33dd1949f0b5ad62b3e0ba53d76d64c1ffd290bce143aeddacd4ef4f1aa13` |
| `watch-main.sh` (not in a bundle) | `d81d2af3ad46421032c9371fe535c56235a87b94855109c874a16ded48d3c5ef` |
| bundle Q8 (`main_run.mjs`, `reply_log.mjs`, `preflight.mjs`, `items.jsonl`, `main.sbatch`, `arm-q8.sh`) | `101980231c1f1ba0258eb9ee789fc2ad7309f80e721d811a59c0277b5275c25c` |
| bundle Q32 (same, `arm-q32.sh`) | `308ae7c2a13adc91c0db4cecae7669ce7e196840c16c2c5c329615659d196ccd` |
| bundle M24 (same, `arm-m24.sh`) | `3c4804950931ac28dfc7163c14f26f2274ed15ee68a901dc6566cd0564c42410` |

If any bundle file changes, `python -B make_cards.py` writes new cards and this table needs new hashes and a new preflight line before any arm runs.

## Cost caps

Each job asks for 1 GPU for 2 h at most, which holds 72 cores and 115 GB, so it bills 0.25 of a node: 2 GPU h per job, 6 GPU h for the three cards. The ceilings are 50 GPU h in total and 24 h per job; `make_cards.py` refuses cards over either. The preflight adds a few minutes of the job's wall time before the server starts; it needs no GPU.
