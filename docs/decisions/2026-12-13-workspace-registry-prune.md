# The daily runner drops a listed project whose folder is gone, and keeps one whose volume is away

Date: 2026-12-13
Status: accepted
Links: PR #1502; `changelog.d/fix-workspace-list-prune.md`; `tests/host/workspace-registry-prune.test.ts`

## Context
`workspaces.json` under the global root only grew. On one dev box it listed 129 projects, and 119 of those folders were gone. About 110 of them were `hippo-pack-*` temp folders that `npm run smoke:pack` listed, because it ran the packed CLI with the developer's real HOME.

## Evidence
- `scripts/smoke-pack.mjs` passed the parent env to every packed-CLI call, and `init` lists its folder in the real global root.
- `src/host/workspace-registry.ts` had register and list, and no remove path. The runner skipped a folder with no `.hippo` and kept it listed.

## Decision
- smoke:pack runs the packed CLI in a sandbox home, and checks that `init` listed the smoke project there.
- `hippo daily-runner` drops an entry when stat fails with ENOENT or ENOTDIR and its volume root exists. The volume root is the drive, the share, or the mount folder under `/Volumes`, `/media`, `/run/media` or `/mnt`. Any other stat error keeps the entry.
- A failed prune write logs a warning, and the run carries on with the same exit code.

## Alternatives considered
- Init does not list a temp folder: every process test lists a temp project, so it needs a test-only switch in shipped code.
- Prune when the list is read: the prompt hook server reads the list on each prompt, and a stat pass there adds latency to every prompt.
- A `hippo` prune verb: the leak is automatic, so a manual step leaves it in place for every user who never runs it.
- A lock around the registry: `registerWorkspace` already has the same read-modify-write window, and the runner runs once a day.

## Consequences
- The list stays at the projects that exist. The prompt hook server answers only for those.
- A mount point that keeps its empty folder when unmounted, such as a fixed `/mnt/<n>`, reads as gone. `hippo init` there lists the project again.
- A `hippo init` that registers during the prune's stat pass is lost. Running it again lists the folder.

## Reconsider when
- Users report projects dropped from fixed mount points: read the OS mount table.
- The registry gets more writers than `hippo init` and the daily runner: add a lock.
