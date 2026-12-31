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
- The check against deleted words is slow for long files. With 38 deleted notes, 400 new files of 200 words took 38 s in one write transaction. The start hook has 30 s, and 5 s on old installs.

## Decision

- The start hook of Claude Code reads in new memory files before it prints the rules. It does this only for the folder's own store. It does not do it for the global store, a shared store, a read-only store or the pilot holdout.
- It asks Git only when a layer folder holds a file whose id the store does not know.
- It reads in a file only if Git tracks it and the working file is the same as on `origin/HEAD`.
- A chat start reads for about 2 seconds. The next chat starts read the rest. Each group of 10 files is one write transaction.
- Each Git call gets 2 seconds. A Git call that fails means that no file counts as merged.
- It leaves out a file whose text holds the words of a note that a person deleted or rejected here. It asks with no time, so the text counts as said before the delete. It asks the marks under every name of this store's project and under the name in the file. The rule for short texts is the one of the chat saves: a deleted note of one or two words holds back only a file that says these words and no more.
- The `git diff` call does not refresh the index of the user's repository. A file whose time changed and whose text did not then counts as changed, until a `git status` of the user refreshes the index.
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
- "Main branch" means `origin/HEAD`. If `origin` is your own fork, a chat start gets nothing until the main branch of the fork holds the file. If no remote has the name `origin`, a chat start gets nothing. `hippo init` still reads it in.
- A file that the store keeps refusing, such as a teammate's copy of a rule that you deleted, makes each chat start ask Git again. This takes about 70 ms. The chat start also checks the file again. If such files alone take 2 seconds, the files after them wait for `hippo init`.
- A chat start reads 10 files at a time and looks at the clock between them. With 38 deleted notes, 10 new files of 1,500 words each took 6 seconds. Another hippo command that writes in that time can fail as busy. An old installation that still stops its hooks after 5 seconds then prints no rule. `hippo init` reads the files in, and `hippo hook install claude-code` raises the limit.
- A newer rule of a teammate that holds words which you deleted stays out at a chat start. `hippo init` reads it in.
- The first open of a store with no memory row that finds files reads every file, also the files of a checked-out branch, and asks no mark, as before. So a rule that you deleted can come back if it was the only note and a teammate's file holds it.
- A delete counts in the store where you made it, as before. A rule that you deleted in your home store can arrive in a project with a teammate's file: there it is a rule of the team.
- A file with a value that this hippo does not know, such as a new `kind`, stops the import at its group of files. The files after it stay out, and `hippo init` stops at it too, as before.
- The delete of a private note counts only in the scope of that note, as before. The same words in an open rule of a teammate show.
- A rule that you deleted under another name of the project (a clone in another folder without a remote, a renamed remote) can come back, if the file does not carry that name.
- A rule that a teammate typed in a fork keeps the name of the fork. The store reads it in but does not show it in this project, also after `hippo init`, as before.
- A linked worktree or a clone where nobody ran `hippo init` has no store, so a chat start reads nothing there, as before.
- A file that you edit under `git update-index --assume-unchanged` or `--skip-worktree` counts as merged, because Git does not report it.

## Reconsider when

- People who use other agents ask for the same at their chat start.
- Teams often keep their main branch on a remote that is not `origin`.
