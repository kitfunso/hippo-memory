### Fixed

- **Codex sessions in PowerShell and Git Bash on Windows are saved.** Only the cmd launcher was wrapped.
- **Git Bash still finds Codex after hippo wraps a codex.exe.** Only a cmd file was left, which Git Bash does not start.
- **A Codex session leaves a handoff and closes its task snapshot.** Its end stopped after the summary. A shared store takes no handoff.
- **Codex starts with hippo when your Windows user name has an accent.** The start file named a path that Windows read with wrong letters.
