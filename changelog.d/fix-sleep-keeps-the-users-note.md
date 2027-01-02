### Fixed

- **Sleep no longer joins your note with an agent's note that says something else.** A `verified` note, such as one you state with `hippo remember`, is now joined only with other `verified` notes, and never with one from an imported file, Slack or GitHub. Before, one `inferred` row could show the agent's value on top of yours, and an `--observed` copy of your words could take them into that row.
- **Of two equal notes, sleep and `hippo dedup` now keep the `verified` one,** also when the other is stronger.
- What else changes: your typed notes are no longer joined with imported or captured notes. A note an agent saves without `--observed`, as every save over MCP is, counts as `verified` and can still be joined with yours. Notes joined before stay joined until `hippo forget <id of the joined note>`.
- One case is left: when sleep has already joined agent notes and you then type one of them word for word, recall shows only that join. `hippo forget <id of the joined note>` shows your note again.
