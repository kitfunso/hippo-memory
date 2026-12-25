### Fixed

- **On Linux and macOS, recall and the prompt hook work when the home folder is read-only.** In a sandbox that mounts the home folder read-only, SQLite could not make its side files next to the global store, so `hippo recall`, `hippo context` and the prompt hook ended with "unable to open database file", also in a project that can be written. Such a store is now read as it stands.
