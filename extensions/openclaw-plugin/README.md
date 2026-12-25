# Hippo Memory - OpenClaw Plugin

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.

The plugin puts your project's memories in front of the OpenClaw agent at session start, saves the errors its tools hit and gives it hippo's memory tools. Claude Code, Codex, Cursor and any MCP client read the same store.

## Install

```bash
# Install directly from npm
openclaw plugins install hippo-memory
openclaw plugins enable hippo-memory

# Or link the local plugin folder for development
openclaw plugins install -l ./extensions/openclaw-plugin
```

OpenClaw asks twice before it installs: for the source and for the plugin's capabilities. In a script, with no terminal to ask on, the install stops with an error; add `--force --accept-capabilities`.

If you prefer manual file copy instead of the plugin installer:

```bash
mkdir -p ~/.openclaw/extensions
cp -r extensions/openclaw-plugin ~/.openclaw/extensions/hippo-memory
openclaw plugins registry --refresh
openclaw plugins enable hippo-memory
```

At each start the plugin deletes folders in `~/.openclaw/extensions/` whose name starts with `hippo-memory.bak`. Keep your own backup in another folder.

## Configure

Add to `openclaw.json`:

```json5
{
  plugins: {
    entries: {
      "hippo-memory": {
        enabled: true,
        config: {
          budget: 1500,          // token budget for context injection
          autoContext: true,     // auto-inject memory at session start
          autoLearn: true,       // auto-capture errors (filtered, deduplicated, rate-limited)
          autoSleep: false,      // queue detached hippo sleep after heavy sessions
          framing: "observe"     // observe | suggest | assert
          // root: "C:/path/to/workspace/.hippo" // optional override
        }
      }
    }
  }
}
```

Restart the gateway after enabling.

`autoSleep` is off by default so consolidation does not compete with the live
session. If you turn it on, the plugin schedules `hippo sleep` in a detached
background process on `session_end` once the session has created at least 10 new
memories, then returns immediately to OpenClaw.

Strict daily consolidation does not depend on `autoSleep`. `hippo init` /
`hippo setup` install one machine-level daily runner that sweeps every
registered Hippo workspace and runs `hippo learn --git --days 1` followed by
`hippo sleep`.

## What It Does

### Auto-context injection

hippo reads the relevant project memories at the first message of a session and puts them into the system prompt of each message. It reads them again after five minutes, and at each message while there are none yet. No manual `hippo context` needed. The agent sees memories from past sessions without any explicit tool calls.

By default the plugin runs Hippo from the current agent workspace, so Hippo uses that
workspace's local `.hippo/` store and automatically merges any global `~/.hippo/`
store during `recall` / `context`. You only need `config.root` if you want to
override workspace auto-detection.

### Session-end auto-sleep

When `autoSleep` is enabled, Hippo does not block OpenClaw shutdown waiting for
consolidation. The plugin records the session end event, spawns a detached
`hippo sleep` worker, and returns. If detached spawn fails, it falls back to the
old inline `sleep` path so consolidation still happens.

### Agent tools

The plugin registers these tools for the agent to call:

| Tool | Description |
|------|-------------|
| `hippo_recall` | Search memories by topic (always available) |
| `hippo_remember` | Store a new memory (always available) |
| `hippo_outcome` | Report if recalled memories helped (always available) |
| `hippo_status` | Check memory health (optional) |
| `hippo_context` | Smart context from git state (optional) |
| `hippo_conflicts` | List open memory conflicts (optional) |
| `hippo_resolve` | Resolve a conflict by keeping one memory (optional) |
| `hippo_share` | Share a memory to global store with transfer scoring (optional) |
| `hippo_peers` | List projects contributing to global store (optional) |
| `hippo_wm_push` | Push a note into working memory, 20 per scope (optional) |

### Error capture filtering

When `autoLearn` is enabled, the plugin captures tool errors as memories. To prevent memory pollution from repetitive infrastructure noise, three filters are applied:

1. **Noise pattern filter.** Known transient errors (browser timeouts, image path restrictions, `ECONNREFUSED`, `ENOENT`, `Navigation timeout`, etc.) are silently skipped.
2. **Per-session rate limit.** Maximum 5 error memories per session. Prevents runaway error storms from flooding the store.
3. **Per-session deduplication.** The same error from the same tool is only captured once per session, even if it fires repeatedly.

Errors that pass these three filters are stored with `hippo remember`.

### Model calls

Storing a memory makes no model call. The exception is `hippo sleep`, which also starts by itself after 50 new memories. It sends memory text to a model when `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` is set, and `{"extraction":{"enabled":false}}` in the store's `config.json` turns that off.

## Requirements

- `hippo-memory` CLI installed globally: `npm install -g hippo-memory`
- A `.hippo/` directory in your workspace: `hippo init`
- Optional shared global store: `hippo init --global`
