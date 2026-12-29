### Fixed

- **A session in a folder with no store of its own now leaves no hand-over note.** The note quotes your last typed messages, and it went to your global store. Decisions from that session are still saved there under the project's name. Notes that older versions wrote to the home store stay there. `hippo handoff latest` in the home folder can still show the newest one until a home session writes its own.
