# Lesson guards are files next to the store, checked at the end of a turn

Date: 2026-12-24
Status: accepted
Links: CONTEXT.md (Guard, Alarm, Question, Request)

## Context
A stored lesson reaches the agent as text, and the agent can still break it. A small check made
from one user correction can look at the work itself.

## Constraints and evidence
All numbers are from 24 Dec 2026: 50 study guards, real Claude Code turns of this computer.

- Live replay, sample A, 600 turn ends: 0 guard errors, 24 alarms on 21 turns. One guard made 14,
  about 10 of them false. The bar (at least 2 in 3 alarms true) failed.
- Second run, sample B, 600 fresh turn ends, noisy guards refused first: 16 alarms, 4 true,
  12 false. False alarms were 2.0 per 100 turns, at the edge of the bar. 1 in 4 true failed the bar.
- Why they were false: the check sees one turn only, does not know what a call was for, or judges
  a file from a patch.
- Third test, the agent that did the turn answers each alarm: it rejected 17 of 20 false alarms
  (bar 16) and confirmed 5 of 6 true ones (bar 4). Passed. It answered in text only, so this does
  not show how often a repeat gets fixed.
- Fourth test, one question for all alarms of a turn and 600 characters of each correction: it
  rejected 14 of 20 false alarms (bar 16) and confirmed 6 of 6. Failed.

## Decision
- A guard is a file next to the global store, not a row in it.
- It belongs to one Claude Code memory note and to the text of that note.
- It runs when a turn stops.
- A guard gets each file's path from the top of the file's repo (`src/app.py`), and a full path only
  outside a repo. The study's guards were proved on that form: on the study's own turns they catch
  117 of 130 repeats with repo paths and 93 of 130 with full paths.
- A file that only the shell wrote counts when a command of the turn names it, its modified time
  lies inside the turn, and it lies in a git repo that does not ignore it. The name keeps out the
  work of other sessions, the time keeps out old work, and git keeps out build output.
- The steps of one file (commits, file-tool edits, disk) join into one change. A gone file drops
  out, deleted status comes only from commits, and a text that is not known stays null.
- An alarm is a question to the agent, not a verdict. hippo asks once and never blocks twice for it.
- The question is the one of the third test: one guard for each question, up to 6,000 characters of
  the correction, an answer that starts with "Broken:" or "Not broken:".
- One "Not broken" turns a guard off. On 600 real turns the agent's "Not broken" was right 18 times in
  19, and three guards made 11 of the 13 false questions at real stops.

Requesting the first guard at Stop meant paying for a process after every turn with no guards.
The existing PostToolUse hook already sees the feedback note as soon as the agent writes it.
It now starts the import, then asks the agent to make a guard after finishing the task. Only an
alarm can interrupt the end of a turn. A separate mark keeps requests on while Stop is absent.

## Alternatives considered
- Tie a guard to store rows: import, tenants, scopes and replaced rows each brought new cases.
- An extra `root` field beside a full `path`: no guard needs it today.
- Take every changed file of `git status`: other sessions share the checkout, so their work would
  be blamed on this turn.
- Read heredoc text out of the commands: it misses `sed -i`, scripts and redirects.
- Treat an alarm as a verdict: 12 of 16 alarms were false.
- One question for all alarms of a turn, with short corrections: failed the fourth test.
- Refuse a guard with any false firing in sample A: 6 alarms in B, 3 true, but the rule was found
  after reading B, so it needs fresh turns.

## Consequences
- Claude Code notes only. A correction saved only with `hippo remember` gets no guard.
- A correction retired only in hippo keeps its guard until its note is edited or deleted.
- A guard whose note changed does not run.

## Reconsider when
- A live proof shows that the agent says "fixed" and does not fix.
- Questions come on more than 3 turns in 100.
