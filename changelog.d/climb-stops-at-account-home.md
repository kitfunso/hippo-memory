### Fixed

- **A run with a moved home folder no longer writes to your real memories.** A test that points `HIPPO_HOME`, `HOME` and `USERPROFILE` at a throwaway folder, but works in a temp folder inside the real home, climbed up to the real `~/.hippo` and used it as the project store. The climb now also stops at the account's own home folder, which those variables cannot move (`src/host/project-identity.ts`).
