### Fixed

- **`hippo explain` lists the memories that `hippo recall` prints.** It had its own price for each row, so with a small budget, a plan line, a session
  goal or `--physics --include-superseded` it showed rows that recall left out, or another order. Both commands now use one path. The breakdown also names
  the boost of a session goal. When the global store is the store you ask, `mode` and `candidates` count it once.
- **A shortened text ends after a whole letter.** An emoji takes two places in a string, and 21 previews and stored parts could keep one half of it, which shows as a
  question mark. It touched `explain`, `share`, `watch`, `dag`, `assemble`, `import`, `dedup`, `eval`, `capture`, `sleep`, `github dlq replay`, the refine
  prompt, the graph page and its names, the name that signs a comment, and the stored text of a failed command.
- **A log entry is one line for every reader.** The Unicode line and paragraph ends (U+2028 and U+2029) passed into the log, so a text from outside could start a line
  that looked like hippo's own. The plain form now has a space there, and the JSON form has the escape.

No ledger row: each fix of this branch has its own new test, and the ledger is being worked on in another branch.
