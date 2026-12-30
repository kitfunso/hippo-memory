# Codex compaction hooks, watched on 30 December 2026

Codex CLI 0.177.3 on Windows, the real TUI with `--no-daemon`, a local model, throwaway Codex and hippo homes.
The four hooks were trusted on Codex's own review screen. A rule was typed, then `/compact`, twice.

- `pre-compact.log` showed `codex PreCompact: save started` and `codex PostCompact: save started` both times.
- The compaction `SessionStart` hook put the `Restored after compaction` snapshot into the next request.
- `hippo recall` found nothing before and returned the typed rule after.
- The first `PostCompact` run hit the limit of the time, 10 seconds. The limit is now 30 and has not been watched.
- The `PostCompact` save also stored lines from Codex's own summary.

Not watched: automatic compaction, daemon mode, an OpenAI model, an npm install.
