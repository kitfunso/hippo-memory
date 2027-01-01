# A chat in a Git worktree uses the project's store

Date: 2026-12-31
Status: accepted
Links: `src/host/project-identity.ts`; `src/surface/cli/init.ts`; `src/surface/capture/session-digest.ts`; `src/surface/capture/typed-history.ts`; [the rule page](2026-12-25-rule-page.md)

## Context

A project has its own `.hippo` store. A chat in a linked worktree beside the project did not get the rules that were saved there. A chat in any worktree with the `.hippo` text copies in Git did not get them either. The store search looked upward from the working folder only. What such a chat saved went to the home store, or into a store that goes when the worktree goes.

## Decision

- The store search has one more step. It applies to a linked worktree of a checkout with a `.git` folder, when no `.hippo` with a `hippo.db` lies between the working folder and the worktree's root. Hippo then takes the `.hippo` that the main checkout has for the same folder, or above it up to the main checkout's root. With none there, nothing changes.
- A main checkout counts only when Git's own folder for the worktree names this folder back. A `.git` file is only a claim: a copied or shipped folder can hold one that names another repository, and its chats would then use that repository's store. A worktree that a person moved by hand, with no `git worktree repair`, fails the same check, so it keeps the home store, as before.
- A session in a worktree gets a session summary in the project's store. The summary names each changed file from the worktree's root, or from its folder that matches the store's folder.
- The `hippo_recall` and `hippo_conflicts` tools read the folder's store alone, in a worktree as in the main checkout.
- The store and the project name come from the same step, so they always agree.
- The names that the folder had before stay as aliases of the project, so older notes in the home store stay in view. Plain folder names stay out of the home store's reads.
- `hippo init` in such a folder acts on the main checkout's store and makes none in the worktree. It also reads in the notes that the worktree's branch has in Git, and writes no copy of their files into the main checkout, because such a copy stops a later merge of that branch. `hippo init --scan` leaves such a worktree out.
- A known limit: a note that a chat saves in a worktree has its text file in the main checkout, so `git add .hippo` in the worktree does not find it. A second limit: `hippo init` in a worktree with an unmerged branch brings the notes of that branch into the project's store, and they stay.
- A known limit: in a sub-folder of a worktree, `hippo init` still refuses, and the `.hippo` folder that its message asks for does not help.
- A submodule, a worktree of a submodule and a bare repository have no main checkout with a `.git` folder for this step, so nothing changes for them.
- A worktree that has its own database keeps it. Hippo moves and deletes nothing.

## What this changes in the rule page record

[The rule page record](2026-12-25-rule-page.md) says: "A linked worktree beside its repo, with no settings of its own, shows the page by the global `pinnedInject` switch, as each hippo hook does there." This is no longer true. Such a worktree now uses the project's store, so the project's own `pinnedInject` switch counts too.

To build the page, hippo reads the switches of the worktree's own `.hippo/config.json`, or else of the one in the nearest folder above it, and of the main checkout. "Do not save" in one of them still leaves the folder out. For all other work, the settings of the store that hippo uses count.

## Alternatives considered

- Run `hippo init` in each worktree. That store goes when the worktree goes, and it does not have the project's rules.
- Move the rows of an existing worktree database into the project's store. A move of saved notes can lose or double them, and the person did not ask for it.

## Reconsider when

- Users report a worktree that kept its own database and does not show the project's rules.
- The OpenClaw plugin or the Pi extension must find the store of the main checkout too. They search for `.hippo` by themselves.
