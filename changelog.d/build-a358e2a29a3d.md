### Fixed

- **A question in other words finds the right note.** With the search model on, a note that shared only words such as "what" and "do" could stand above the note that answers. A note's words now count by how rare the shared real words are in the search. The variety step also no longer lifts an unrelated note over notes that match clearly better.
- **What a user sees.** `hippo recall`, the MCP recall tool, HTTP recall with a `mode`, `hippo context` and the package search can give another order and other scores. `hippo explain` prints the word weight that each note got, for example `weight=0.03` where it printed `weight=0.40`. A store with no vectors answers as before.
- **A store that is only partly embedded.** A note with no vector keeps its whole word weight, so it can now stand above an embedded note that it stood below. Run `hippo embed` for the project store and `hippo embed --global` for the global store.
