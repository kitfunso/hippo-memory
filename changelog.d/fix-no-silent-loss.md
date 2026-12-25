### Fixed

- **`hippo wm push` tells you when it could not keep a note.** A full list dropped a less important new note and still said "Pushed". It now fails for that one, and it names an old note that had to go.
- **`hippo watch` keeps the error of a tool that prints it on stdout.** Only stderr was saved, so the note of a failed test run could miss the reason. Of a long output it keeps the first error and the end. The command now writes to a pipe, so a tool that prints colours or live progress only on a terminal prints plain text.
- **A new version of a policy, skill or process says which field it lost.** An end date or a trigger that you did not type again was gone without a word. The line gives the old value and the command that sets it.
- **The merge that `hippo projects` suggests works as printed.** It named the folder and left out `--global`.
- **`hippo projects merge` refuses a name that no project can have.** Notes moved to a name with capital letters were read by no project.
- **`hippo status` counts the pinned notes that reach no prompt.** The prompt hook skips pins over its size limit and never said so.
