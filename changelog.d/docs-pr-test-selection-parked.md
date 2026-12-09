### Internal

- **A decision record says why PR CI keeps the full test suite.** GitHub gives this repository no merge queue, so a PR run that skipped tests could let a failing test reach `master`. `docs/decisions/2026-12-02-pr-test-selection-parked.md` names the evidence, when test selection opens again, and the next speed targets.
