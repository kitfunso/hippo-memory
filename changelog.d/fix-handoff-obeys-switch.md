### Fixed

- **With `capture.userMessages` off, a chat's end and a compaction keep no list of your messages.** Before, the handoff, the compaction snapshot and the stored compaction summary still held them in the project's store. With `capture.userMessages` off, hippo no longer hands back your last messages after a compaction; the agent's own summary stays. Hippo saves only the memories from that summary. A snapshot that you save with `hippo snapshot save` stays too. The switch acts on the machine where the chat runs: a hippo server that gets the chat from another machine does not read it.
