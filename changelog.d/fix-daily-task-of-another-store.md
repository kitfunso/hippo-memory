### Fixed

- **`hippo init` leaves the daily task of another store alone on Windows.** Windows has one such task for the whole PC. An init in a shell with another `HIPPO_HOME` moved the task to that store, and the first store got no daily run. Init now says which store the task runs for and how to move it. When it updates a task, it shows the old and the new command.
