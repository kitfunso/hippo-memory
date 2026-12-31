# Memory quality: the gate judges where a memory came from, never a person's words

Date: 2026-10-05
Status: accepted
Links: `src/memory-quality.ts` (`isAutomaticEntry`, `isReusable`, `isWorthSurfacing`); `src/quality-repair.ts`; `src/api/sleep/dormant.ts` `restoreDormant`; CONTEXT.md "Automatic memory"

## Context
The quality gate from #493 refuses fragments, raw tool output and build chatter. Its checks are regexes, and at build time they flagged 4 of 5 ordinary hand-written rules.
So the gate must never decide what a person keeps. The open question was how to tell a row hippo wrote from a row a person wrote, once promote, share, restore and invalidation have touched it.

## Decision
A row is automatic only when its confidence is `observed`, `inferred` or `stale`, it has no `was-verified` tag, and its provenance names a hippo writer: source (capture, git-learn, git, consolidation, `compaction:*`), a writer tag (`captured`, `compaction-memory`, `git-learned`) on a promoted or shared copy, `extracted_from`, `dag_level >= 1`, or a bundle header.

Source alone was not enough: promote and share rewrite source but keep tags, so a promoted capture escaped the gate.
Tags alone were too much: a person can set them, and `hippo import --markdown` turns a "## Captured" heading into the tag `captured`. So a writer tag counts only where source no longer can, on a `promoted:` or `shared:` row.
Refusing `verified` does one job: a row restored from an audit repair is stamped `verified` and leaves the gate for good, with no lookup in `audit_log`, which `audit prune` deletes. Invalidation or a replacing decision overwrites `verified` with `stale`, so `markStale` adds the `was-verified` tag to keep that stamp. For a row made stale before the tag existed, `audit repair` also skips a stale row that another row names in `superseded_by`.

Only certain defects act. An uncertain reason such as possible-fragment stores the row and lists it for review. A bundle is judged by its parts and held back only when every part has a certain defect, because its parts may be a person's words.

## Consequences
A future automatic writer that leaves confidence at the `verified` default escapes the gate. That fails safe: a defect gets through, a person's row is never hidden.
An invalidated automatic row (`stale`) stays under the gate. `audit repair` can move it to dormant storage, and the quality audit only warns about it. The confidence slot still holds both who vouched and whether the row was invalidated; splitting that slot is open in TODOS.md.
A promoted copy of a person's note that carries a writer tag reads as automatic. Closing that needs the original writer stored on the row, which copies keep; it is in TODOS.md.
