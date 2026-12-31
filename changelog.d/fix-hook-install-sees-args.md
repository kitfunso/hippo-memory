### Fixed

- **A hook install for Claude Code now sees a prompt hook that you wrote as `command` plus `args`.** `hippo hook install claude-code` looked only at `command`, so it added hippo's prompt hook beside yours, and two hooks ran at each message. Written that way, a hook that runs `hippo context`, or a script with a name such as `hippo_context.py`, now counts, also for `hippo doctor`. If you have both today, remove the one that you do not want.
