### Fixed

- **An upgrade of hippo no longer breaks `codex`.** A version manager removes the old hippo folder, and the wrapper pointed into it. The wrapper now starts the real Codex and prints how to repair it. `hippo hook install codex` and the routine re-apply rewrite a wrapper whose target is gone or older. A wrapper written by an earlier release needs one such run.
