### Fixed

- `hippo init` and `hippo sleep` in a git repo with no commits no longer print a warning with a stack trace. A new repo has no history to learn from yet, which is a normal start.

### Docs

- The README says that a new store's two `hippo doctor` warnings are normal, and that the Claude Code plugin and the `hippo init` hooks are alternatives.
- New `REVIEW.md`: the capture breaks users already hit, for reviewers to check when a diff touches `src/surface/capture/`.
