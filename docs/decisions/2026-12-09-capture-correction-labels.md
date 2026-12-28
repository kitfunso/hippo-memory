# A reply with a correction label pins; a rule that retires a code span supersedes the old one

Date: 2026-12-09
Status: accepted; amends `2026-11-04-capture-statements-stay-notes.md`
Links: [`docs/plans/2026-12-09-capture-correction-labels-plan.html`](https://github.com/kitfunso/hippo-memory/blob/dca614abdcdf2b515f7d8aa4b2daf19518314297/docs/plans/2026-12-09-capture-correction-labels-plan.html); `changelog.d/fix-capture-r4-corrections.md`; Z0 round 4 miss analysis (local, `Documents/z0-r4-miss-2026-12-09/`)

## Context
Z0 round 4 taught rules through replies of the form `No: <rule>, because <reason>. Please fix it.` and `Yes, keep doing that: <rule>, because <reason>.`. Since #1165 such a reply with no rule word stays an unpinned note, and a rule that does pin keeps its `No:` label.

## Evidence
- Replay of the 512 round 4 teach sessions through 3.22.0 capture: 80 lessons pin, and 62 of those 80 keep the label. Routing a labelled reply through the reply gates as a rule pins 398. The run build pinned 440.
- This build pins 390 of 512. A code review showed that the label with the reply gates alone pins one-off orders such as "No: revert `src/net.ts`.", so a labelled sentence also needs a reason ("because"). A limit word as a second way in added 0 of the 390 cells and pinned orders such as "No: only change `fetchJson` in this file.". One lesson (8 cells) gives its reason in a later sentence and now stays a note.
- Once the label was cut, the log-line check dropped one more lesson (9 cells): "Error wrapping: use `errors.Wrapf`..." matched `^\w*Error`. A real log line has a colon after the error word.
- In the round 4 transcripts the agent read a kept "No: X" as "do not X".
- Replay of 39 real sessions (the #1165 pick rule: newest, 12 to 400 typed turns, median turn under 220 characters): 0 replies open with the colon label. 3 open with "no," and all 3 are one-off orders, such as "no, do the critique properly like <file>".
- Of 8 round 4 reversal pairs, 5 say "`X` is no longer the test command". Sonnet with hippo followed the old rule in 12 of 66 tasks, and hippo showed the old rule in 9 of those 12.
- To repeat: `real-precision.mjs`, `capture-replay.mjs` (with `FIX_DIST`) and `reversal-store.mjs` in that folder.

## Decision
- A later reply sentence that opens with `No:` or `Yes, keep doing that:`, has 4 or more words and gives a reason ("because"), takes the reply gates (2 words with code, or 4 with a limit word; no praise, no log line) and pins as a user rule. "No: revert `src/net.ts`.", "No: only change `fetchJson` in this file." and the comma form "no," stay notes.
- Capture strips the two labels, as it strips `rule:`, for pattern rules and model picks.
- A stated rule that says "`X` is no longer" plus a role word (the, our, used, needed, required, supported, allowed, valid, in use), with no fault noun such as problem or bottleneck in the next three words after "the" or "our", supersedes each live user rule of the same tenant and project that names `X` in backticks, in the same write. A rule that already says not to use `X` (not, never, avoid, stop, instead of, rather than, don't) stays.
- The log-line check needs a colon after an error word or its code (`TypeError:`, `Error CS0246:`), so a rule that opens "Error wrapping:" is not read as pasted output.

## Alternatives considered
- Pin every reply that opens with "No" or "no,": the real-session replay shows it brings back one-off orders, which #1165 removed.
- The label with the reply gates and no reason check (398 cells): it pins one-off orders and status lines.
- Strip only at render time: the stored text and its duplicate key keep the label, and new rows still carry it.
- Retire on any "`X` is no longer": the ship review showed "`npm test` is no longer flaky" would retire a rule that still holds. The ship-readiness review showed the same for "is no longer a problem" and "the problem", so "a" left the role words and a fault noun blocks "the".
- Also retire on "instead of `X`": no round 4 pair uses it, and it can retire a rule that agrees, such as "Avoid `B`".
- Model capture (`capture.followUpRules`): needs a key and is off by default.

## Consequences
- A person can teach a rule with no rule word by opening the reply with the label. Real sessions on one machine never used the label, so the gain shows where people or harnesses write corrections in that form.
- Rows saved before this change keep their label; `hippo forget` removes them.
- A retired rule leaves the session rule block with no capture output line; `hippo recall --include-superseded` shows it. The same words cannot pin it again, because the retired row still holds them: reword it, or forget the old row first.
- Sleep auto-share copies a pinned rule to the global store, and the retire leaves that copy live. Session start does not print it, but recall can still show it.
- The gain in repeat mistakes is not measured. Only a new paid Z0 run measures it.

## Reconsider when
- A real-session replay shows labelled replies that are one-off orders.
- Users write reversals in plain words more often than with code spans.
- Labelled corrections often give their reason in a later sentence.
