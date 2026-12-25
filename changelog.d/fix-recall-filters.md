### Fixed

- **`hippo recall --physics` says when it ranks the classic way.** One global note in the results switched physics off without a word.
- **A fact that sleep took out of a note no longer hides the note.** The fact removed its own note from the results, also when the note was the better match.
- **`hippo recall --layer` finds its match under a small budget.** Notes of other layers used up the budget first, and the answer could be empty. The same holds for `--outcome`.
- **`hippo recall --multihop --scope` raises the notes of that scope.** It read the scope from the environment only and ignored the flag.
- **`hippo explain` ranks the same notes as `hippo recall`.** It stopped in a folder with no store and left out the multihop setting. Its JSON now marks text from outside as untrusted.
- **A project brief leaves out replaced notes.** It listed them as facts.
- **`hippo eval --bootstrap` asks no question about a replaced note.** Such a question could only score 0.
