### Fixed

- **`hippo context --auto` and `hippo_context` show your pinned rules while files are changed.** With a changed file, hippo guesses the topic from git and searches for it, and that search left out each pinned rule that did not match. The pinned rules now come first and the matches after them, in the room that is left. Words that you type are still a pure search.
