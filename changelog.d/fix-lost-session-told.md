### Fixed

- **Claude Code now tells you when the last session was not saved.** A locked store or a chat file that hippo could not read lost the session, and the next start said nothing or only that the last sleep failed. Now the next start shows `Hippo: the last session was not saved (<store>: <reason>).` in the line that it shows for a failed sleep. The settings hooks and the plugin both show it. A session with no chat file or no words is not a loss, and hippo says nothing about it.
