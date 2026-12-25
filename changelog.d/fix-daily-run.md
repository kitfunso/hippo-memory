### Fixed

- **Session summaries are saved in a repo on a mapped Windows drive.** The repo was taken for a network path and left out.
- **The daily run finds hippo from nvm, Homebrew and a custom store.** Cron did not know those folders, so the run failed each night. Run `hippo init` once to update an old entry.
- **`hippo init` updates an old daily task on Windows.** It stopped as soon as a task with that name was there, so an old command stayed. The start time stays the same. A task that runs a command of your own is left alone.
- **Hermes notes on Windows keep plain line ends.** Each line of a saved note got an extra carriage return.
- **On an old Node, hippo says which version it needs.** Each command ended in a raw SyntaxError before any line of hippo ran.
