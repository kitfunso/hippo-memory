# Hippo + Claude Code Integration

Add this block to your `CLAUDE.md` (project root or `~/.claude/CLAUDE.md` for global).

---

## CLAUDE.md snippet

````markdown
## Memory (Hippo)

Hippo keeps this project's memory across sessions, in one store that Codex, Cursor
and any MCP client read too.

### At session start

Run this before starting any task:

```bash
hippo recall "<describe what you're about to work on>" --budget 3000
```

Inject the output into your working context. These are things worth knowing.

### During work

When you learn something non-obvious:

```bash
hippo remember "<the lesson in one or two sentences>"
```

When you hit an error or unexpected failure:

```bash
hippo remember "<what failed, why, and how you fixed it>" --error
```

The `--error` flag doubles the half-life, so the lesson lasts twice as long.

When something is permanent and should never decay:

```bash
hippo remember "<important fact>" --pin
```

### At session end

After completing work, apply outcome feedback to the memories you retrieved:

```bash
hippo outcome --good   # the recalled memories were useful
hippo outcome --bad    # the recalled memories were irrelevant or wrong
```

Good marks make a memory last longer, and bad marks make it fade faster.

### Periodic maintenance

What you type is saved when a reply ends: a `Stop` hook runs `hippo session-end --turn --runtime claude-code` beside the chat (`async`), so a chat that dies keeps your words. Claude Code never waits for it, and it calls no model.

Consolidation runs automatically when Claude Code exits (via a `SessionEnd` hook in `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json` when that is set). This is installed by `hippo init`, `hippo setup`, or `hippo hook install claude-code`.

The hook runs `hippo session-end --log-file <path>`, which spawns a detached child process that runs `hippo sleep` then `hippo capture --last-session` in sequence and writes their output to `~/.hippo/logs/claude-code-sleep.log`. Detaching is the only way to survive the TUI teardown, because Claude Code sends SIGTERM to the hook before consolidation finishes.

A companion `SessionStart` hook (installed automatically) prints that log on your next session start between `=== Previous session hippo consolidation ===` banners and clears it. It prints on stderr: Claude Code adds SessionStart stdout to the model's context, and the log is for you, not the model. To read it, start `claude --debug` and open `~/.claude/debug/<session-id>.txt`. When the last sleep failed or a compaction summary was set aside, the hook also shows you one line on screen, such as `Hippo: 1 compaction summary set aside as .bad. Run hippo doctor for details.` Claude Code shows that line to you and does not add it to the model's context.

> **Migration from 0.22.x:** earlier releases installed two parallel SessionEnd entries (one for `sleep`, one for `capture`). They ran simultaneously and were both killed by the TUI before completion, so the log rarely had the `[hippo] sleep complete` / `[hippo] capture complete` lines. Re-running `hippo hook install claude-code` (or `hippo setup`) collapses them into the single detached `hippo session-end` entry. It also takes the pre-0.20.2 `Stop` hook out, which ran `hippo sleep` after every turn.

If you prefer manual control:

```bash
hippo sleep
```

This decays unretrieved memories, merges related episodes into one memory, and
moves faded memories to a dormant store, deleted after 180 days unless restored.

### Check memory health

```bash
hippo status
```
````

---

## Auto-install (recommended)

If your project already has a `CLAUDE.md`, just run:

```bash
hippo init
```

Hippo auto-detects Claude Code and:
1. Patches `CLAUDE.md` with hippo's own block, which is shorter than the snippet above
2. Adds 10 hooks to `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when that is set); the `Stop` one saves what you typed when a reply ends, and the `SessionEnd` one runs `hippo sleep` on session exit
3. Schedules a daily run at 6:15am that stores lessons from the day's commits

To skip the hooks: `hippo init --no-hooks`. To skip the daily run: `hippo init --no-schedule`.

The [Claude Code plugin](../extensions/claude-code-plugin) is the alternative to these hooks. Use one, not both.

## Notes

- Hippo stores this project's memories in `.hippo/` in your project root. Sleep also copies high-value lessons to the global store in `~/.hippo/`, and `{"autoShareOnSleep":false}` in `.hippo/config.json` stops the copies. The store is SQLite (`.hippo/hippo.db`) with markdown mirrors beside it. Commit the mirrors to review rules in a pull request, or gitignore the folder.
- `--budget 3000` is a good default for Claude Code sessions. Increase for larger context tasks. The budget counts the whole printed block, headings and tags included.
- If the project has no `.hippo/` yet, run `hippo init` first.
- For global memory across projects, run `hippo init --global`. The global store defaults to `~/.hippo/` but respects `$HIPPO_HOME` and `$XDG_DATA_HOME/hippo`.
