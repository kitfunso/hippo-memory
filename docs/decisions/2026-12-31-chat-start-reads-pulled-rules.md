# A chat start reads in the memory files that a git pull brought

Date: 2026-12-31
Status: accepted
Links: `src/api/store-init.ts` (`loadPulledNotes`); `src/surface/cli/shared.ts` (`mergedInGit`); `src/store/sqlite/folder-files/folder-files.ts`; [the record on deleted notes](2026-12-30-deleted-note-stays-deleted.md)

## Context

A team keeps the Markdown copies of `.hippo` in Git. One person types a correction, and it goes to the main branch. A second person runs `git pull`. Before this change, only `hippo init` read new files into a store that held a memory. So the next chat of the second person did not know the rule.

## Constraints and evidence

- On version 3.45.1, a new clone that ran `hippo init` showed 53 of 54 rules. A store that already held memories showed 0 of 54 after a pull and a chat start. It showed 53 of 54 after a second `hippo init`.
- A branch that somebody checks out to review it holds text that no one accepted. A row stays in the database after the person leaves that branch.
- A chat start must not be slow when nothing is new.
- A person who deleted or rejected a rule must not get it back from a pull.

## Decision

- The start hook of Claude Code reads in new memory files before it prints the rules. It does this only for the folder's own store. It does not do it for the global store, a shared store, a read-only store or the pilot holdout.
- It asks Git only when a layer folder holds a file whose id the store does not know.
- It reads in a file only if Git tracks it and the working file is the same as on `origin/HEAD`.
- Each Git call gets 2 seconds. A Git call that fails means that no file counts as merged.
- It leaves out a file whose text holds the words of a note that a person deleted or rejected here. It asks with no time, so the text counts as said before the delete.
- It leaves out a rejected value before the import. So a chat start adds no audit row and no warning for it.

This replaces one sentence of the record on deleted notes: "`hippo remember`, an edit, an import and a sync never ask." The import of a chat start now asks the marks. `hippo init` still does not ask, and no other import asks.

## Alternatives considered

- A Git hook. Each clone would need to install it.
- Read in every tracked file. A branch under review would then plant a rule.
- Load the files in the background. The first chat after the pull would then miss the rule.

## Consequences

- A change or a delete that a teammate made to a memory you hold does not arrive, as before.
- Only the start hook of Claude Code does this. Other agents get the files at `hippo init`, as before.
- A clone with no `origin/HEAD` gets nothing at a chat start. A clone made by `git init` and `git remote add` with a Git before 2.48 has none.
- "Main branch" means `origin/HEAD`. If `origin` is your own fork, or the remote has another name, a chat start gets nothing until that branch holds the file. `hippo init` still reads it in.
- A file that the store keeps refusing, such as a deleted rule that is still in Git, makes each chat start ask Git again. This takes about 70 ms.
- A newer rule of a teammate that holds words which you deleted stays out at a chat start. `hippo init` reads it in.
- A store with no memory row reads each file at its first open, also the files of a checked-out branch, as before.
- A mark counts for the project names of this store. A rule that you deleted under another name of the project can come back.
- A file that you edit under `git update-index --assume-unchanged` counts as merged, because Git does not report it.

## Reconsider when

- People who use other agents ask for the same at their chat start.
- Teams often keep their main branch on a remote that is not `origin`.
