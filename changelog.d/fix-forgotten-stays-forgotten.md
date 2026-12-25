### Fixed

- **`hippo outcome` marks the notes your own window last read.** It could mark another window's notes, and it did nothing for notes from the global store.
- **A forgotten git lesson or session trace stays forgotten.** The next learn or session end read it in again. `hippo unreject` takes the text back. A session that goes on after the forget makes a new trace.
- **A note you forget during `hippo invalidate` stays forgotten.** The run wrote its old copy back.
- **A note you forget, replace or edit during `hippo refine` stays that way.** The run wrote its old copy back.
