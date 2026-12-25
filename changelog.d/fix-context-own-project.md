### Fixed

- **A short preview no longer ends in half an emoji.** The session trail, the fresh notes and the review list could cut a character in two, and agents got a broken sign.
- **Two windows in one project each get their own task back after a compaction.** The project kept one active task, so one window could get the task of the other. `hippo session latest --id` reads the named session too.
- **The task saved at a compaction leaves your prompts after 15 minutes.** It came back about every tenth prompt for the rest of the session. A task that you save by hand stays until the next compaction saves its own.
- **Notes of other projects no longer push yours out of the prompt.** The nearest notes came from all projects, and the others were dropped only afterwards. The project filter now runs first.
- **`hippo context --auto` asks with ten different words from your changed files.** Folder names that repeat took all ten places, and file endings counted as words. Names with other letters now stay readable.
