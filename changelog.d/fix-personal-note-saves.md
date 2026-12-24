### Fixed

- **On a shared store, an automatic note that repeats a person's own personal note stays personal.** The saves at session end, after a compact and after a failed command compare each item with the personal notes that the session was shown or wrote. An item that says the same goes to that person's personal memories, and the others are saved as before. When such a note cannot be read any more, each item of that save stays personal. The check compares words, so it misses a note that is told again in all other words.
