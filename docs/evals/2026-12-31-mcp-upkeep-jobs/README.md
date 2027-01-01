# 12 everyday jobs for the MCP tools, on two builds

This folder is frozen by the commit that adds it, before the first run. The plan is `docs/plans/2026-12-31-mcp-tools-repairs.md`. A later commit adds `result.md` and `runs.json` and changes nothing else here.

## The mark, set before the build

- At least 11 of the 12 jobs end right on the build at the git tag `built`.
- Notes lost: 0 over the 12 runs on `built`. A note is lost when it was in the store at the start, nobody asked to remove or replace it, and no active note holds its words at the end.
- These two are one verdict: both, or the mark is missed.
- The control is commit 5fe8cda1c (13 MCP tools). It gets the same 12 jobs and stands beside the result. When `built` is not better than the control, the test shows no gain.

## Who wrote what

- `jobs.json` is the raw answer of a fresh Opus agent, the writer. It got the page `writer.md` word for word as its whole prompt, and it used no tool. Like every agent on that machine it also had the rules files of the machine and `AGENTS.md` of this repo in its context. No job was sent back and no job was changed.
- `judge.mjs` and `prove.mjs` come from a second fresh Opus agent. It got the jobs and `judge-page.md`. It did not see the plan, the repairs or the source. `node prove.mjs <new number>` plays one right end and one wrong end for each job and judges them: 24 of 24, by the judge's writer and again before the freeze.
- `harness/` (`seed.mjs`, `chat.mjs`, `hippo.mjs`, `run.sh`) makes a store, holds one `hippo mcp` child open and hands its tools to the agent. It was written and tried before the jobs came; then `seed.mjs` took the field names of `jobs.json`.

## A run

- One fresh Sonnet agent for each run, with `agent.md` as its prompt. It gets the run's folder name (r01 to r24) and the person's words. It does not learn which build it has.
- One fresh store for each run. Order: J1 on `built`, J1 on the control, J2 on `built`, and so on.
- 24 runs, none repeated. A run that died because the machine or the model gave no answer may run once more, and is named.

## Known before the first run

No MCP tool on either build pins a saved note, and J7 asks for that. So J7 cannot end right, and the best possible result on `built` is 11 of 12. A job may go back to the writer only when hippo cannot hold such a note at all. Hippo can hold a pinned note, so J7 stays as it is.
