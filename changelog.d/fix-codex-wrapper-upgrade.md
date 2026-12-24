### Fixed

- **An upgrade of hippo no longer breaks `codex`.** A version manager removes the old hippo folder, and the wrapper pointed into it. The wrapper now starts the real Codex and prints how to repair it. `hippo hook install codex` rewrites the wrapper, and `hippo setup` and the routine re-apply do so once its target is gone. A wrapper written by an earlier release needs one such run.
