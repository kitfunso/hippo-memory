### Fixed

- **A session trace keeps the last outcome you gave.** It kept the first one.
- **`hippo sleep --dry-run` counts the merges it would write.** It always said 0.
- **`hippo dedup --dry-run` lists every pair it would remove.** The list stopped at 15.
- **`hippo outcome` refuses `--good` with `--bad`.** It marked the notes as good without a word.
- **A topic summary reads facts with dollar signs as you saved them.** Signs such as `$$` were changed on the way to the model.
- **Two rules that agree are no longer listed as a conflict.** "Always X, never Y" counted for both sides.
- **`hippo_conflicts` shows the start of both texts.** An agent saw only two ids and had to choose blind which memory to drop. A shared store still gives only the ids.
