### Fixed

- **Sleep checks which notes are shared already by their text hash.** Each sleep searched the global store's text index again for the opening words of every shared note, 14 seconds in a store of 50,000 notes. Now only a text that no hash finds is searched for.
