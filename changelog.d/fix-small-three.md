### Changed

- **`hippo init` stops when the store it finds belongs to a parent folder.** Before, it printed "Already initialized at" and exited 0, so later writes went to the parent store. It now names that store, changes nothing and exits non-zero. `hippo init --use-parent` carries on as before; a script that runs `init` inside a sub-folder of a project needs that flag.

### Fixed

- **`hippo promote --server` names the address when it cannot reach the server.** Before, it said only `fetch failed`. It also says when the request may have landed.
- **A failed `hippo github backfill` prints its reason one time.** Before, a second line with the stack followed.
- **The memory of a long failed shell command names its error in more cases.** It now picks a later error line when the 200-character cut splits the first error word, never picks Biome's closing line, and treats `panic:` and `panicked at` as an error near the start.
