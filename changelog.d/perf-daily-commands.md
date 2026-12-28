### Fixed

- **A copied store folder no longer loses notes to the server of the first folder.** The copy carries the pidfile of the running `hippo serve`, so recall and the prompt hook in the copy took the nearest notes from the wrong store and left out notes that only the copy holds.
