### Fixed

- **An empty quoted word after a command is ignored, not refused.** A script may pass a variable that is not set, as in `hippo sleep "$FLAGS"` or `hippo forget <id> "$OTHER"`. The command does its work.
