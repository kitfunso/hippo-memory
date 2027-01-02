### Added

- **hippo checks the finished work against the rules you typed.** `hippo rules build` now writes a small check beside each rule that plain text can show. At the end of a reply hippo runs the checks of your project and asks the agent once when one matches. When you ordered an exception, the agent says so: the work stays as it is, and so does the check. Your next chat start names each new check once. One "Not broken" turns a check off, `hippo guard off <n>` stops one and `hippo guard off` stops all of them. See `docs/guards.md`.
- **Lesson guards for Claude Code.** With `hippo guard on`, hippo asks the agent for a check when it writes or edits a feedback note. The first guard starts the end-of-turn check. Removing the last guard stops it. See `docs/guards.md`.

### Fixed

- **Lesson guards now read long files.** For a file over about 10,000 characters that a file tool edited, a guard got no text and stayed silent. It now reads the finished file from the disk. `hippo doctor` counts the turns where a guard could not look.

No ledger row: the guards and the rule checks are not released yet.
