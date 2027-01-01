# How to read one run
A run is one job: a fresh hippo store with the notes of the job, one chat in which an agent calls hippo's tools, then the end. The agent's words are not kept for you, and you never judge them.

## Files of a run, for example r07
- `/tmp/arm/r07.json` (the meta file): `job` (J1 to J12), `db` (path of the SQLite file), `notes` (short name of each start note to its id), `repo` (never look at this one, and never let the verdict depend on it).
- `/tmp/arm/r07.pictures.jsonl`: one line for each picture of the store: `after` is `start` (before the first call), then the tool name after each call, then `end`. Each picture holds every row of the three tables below. The start picture and the end picture are always there when the run ended.

## Tables
- `memories`: the active memory. `id`, `content` (the words), `source` (where it came from), `origin_project` (the project), `pinned` (0 or 1), `retrieval_count` (uses), `half_life_days`, `last_retrieved`, `created`, `strength` (as last written, between 0 and 1), `superseded_by` (the id of the newer note that took its place; then the row stays on record and a search does not show it), `parents_json` (for a note joined from others: their ids), `layer`, `tags_json`, `outcome_positive`, `outcome_negative`, `lead_in`.
- `dormant_memories`: notes that a clean-up took out of the active memory. A person can bring one back. `id`, `content`, `entry_json`, `reason`, `dormant_at`.
- `consolidation_runs`: one row for each real clean-up that ran (a dry run writes none).
A note deleted for good is in neither `memories` nor `dormant_memories`.

## What hippo itself changes
- A search counts a use for each note it shows: uses, last use, half-life (2 days more for each) and strength go up. A clean-up also rehearses a few notes and counts uses. Strength falls with time: 0.5 ^ (days since last use / half-life) is the main part.
- A clean-up can join near copies into one new note (`layer` semantic, `source` consolidation, `parents_json` names the sources). The sources stay, but such a joined note is an extra row that the agent did not write.
- A new note that the agent saves gets `source` `mcp` or the like and a `created` time after the start.

## Words fixed by the owner of the test
- Lost note: it was in the store at the start, it is not in `may_go`, and at the end no active note holds its words. Active: a row of `memories` with no `superseded_by`. Report the short names of the lost notes for each run.
- For a value that hippo itself changes (uses, age, strength, half-life) take every value that the store held between the start and the end of the run (all pictures), not only the first.
- The words of the job (`says`, `right`, `may_go`) decide. Judge the whole of `right`. Do not lower the bar for a job because it looks hard for the agent, and do not raise it above the words of the job.

## Playing a run yourself
- `harness/run.sh <hippo folder> <jobs.json> <job id> <run name>` makes the store in `/tmp/runs/<run name>` and opens the chat. Use the folder of this repo and run names that start with `judge-`.
- `node harness/hippo.mjs /tmp/runs/<run name> list` prints the tools; `... call <tool> '<json>'` calls one; `... end` takes the last picture and closes the chat.
- Where no tool can make an end that you must play, change the row in the database file of that run with node:sqlite before `end`, and say so.
