# Hippo Memory - Agent Plugin for Claude Code, VS Code and Copilot CLI

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.

The plugin keeps what comes up as you work, such as a rule you stated, a tool call that failed or a fact that changed, and puts it back in front of Claude Code in later sessions. It is the alternative to the hooks `hippo init` installs. Use one, not both.

One folder serves three clients. Claude Code reads `.claude-plugin/plugin.json`, `hooks/hooks.json` and `.mcp.json`. VS Code and the Copilot CLI read `plugin.json`, `mcp.json` and `com.github.copilot/hooks/hooks.json` as an Agent Plugins 1.0 plugin. All three read `.claude-plugin/marketplace.json` at the repository root.

## Install

### From the marketplace

On Claude Code 2.1.275 or later, one line:

```
/plugin install hippo-memory --marketplace kitfunso/hippo-memory
```

On an older Claude Code:

```
/plugin marketplace add kitfunso/hippo-memory
/plugin install hippo-memory
```

### In the Copilot CLI and VS Code

```bash
copilot plugin marketplace add kitfunso/hippo-memory
copilot plugin install hippo-memory@hippo-memory
```

In VS Code, type these two lines in the chat box:

```
/plugin marketplace add kitfunso/hippo-memory
/plugin install hippo-memory@hippo-memory
```

The Copilot CLI gets the session-start context, tool-failure capture, the pre-compact snapshot, session-end capture and the MCP server. VS Code gets the session-start context, the pre-compact snapshot, per-reply capture and the MCP server. [integrations/copilot.md](../../integrations/copilot.md) has the managed-settings block for an organisation, the store the MCP server uses, and what happens when `~/.copilot/hooks/hippo.json` is also present.

### Local install (development)

```bash
claude --plugin-dir ./extensions/claude-code-plugin
```

Or copy it to your skills directory, where Claude Code loads it as `hippo-memory@skills-dir`:

```bash
mkdir -p ~/.claude/skills
cp -r extensions/claude-code-plugin ~/.claude/skills/hippo-memory
```

## Prerequisites

Install hippo CLI globally:

```bash
npm install -g hippo-memory
```

Initialize in your project. `--no-hooks` leaves the hooks to the plugin:

```bash
cd your-project
hippo init --no-hooks
```

## What It Does

Each hook and the MCP server start `node` on a script in the plugin's `scripts/` folder, which runs the `hippo` it finds on your PATH (never one in the project folder). A hook never fails a session: when hippo is missing or errors, the hook exits 0 and prints nothing. This form needs Claude Code 2.1.139 or later.

The per-prompt hook injects pinned rules and matching memories, so the plugin no longer runs a context call at session start.

### Time limits

See [how long Claude Code waits for each hook and how to update the plugin](../../integrations/claude-code.md#time-limits).

### Pinned rules stay in context

The `UserPromptSubmit` hook runs `hippo context --pinned-only --include-recent 5 --format additional-context`, so pinned memories stay in context through long sessions, with up to 5 memories that fit the prompt, by shared words or, with the local embedder, by meaning. Pins leave a quarter of the budget to those memories (`pinnedInject.promptRecallShare`, default 0.25), so they show even with many pins. Set `{"pinnedInject":{"promptRecall":false}}` in `.hippo/config.json` for the five newest writes instead.

### Your rules at session start

The `SessionStart` hook runs `hippo session-rules`. It prints your rule page first, up to 2,200 tokens, when you have built one with `hippo rules build`. Then it prints the rules you stated to this project: the newest that fit 2,000 tokens (`pinnedInject.sessionRulesBudget`), oldest first, and a last line counts the rest. Beside a full page fewer of them fit. It prints nothing when there is no page and no rule.

### Auto-capture errors

The `PostToolUseFailure` hook runs `hippo capture-error`, which reads the failure Claude Code sends on stdin and saves the tool name and error (first 200 characters) as an error memory (2x half-life), marked `observed` because nobody verified it. Routine failures are skipped: interrupts, permissions you declined, "permission denied" errors from the system, searches that found nothing, and `grep`/`find`/`diff`-style commands exiting 1. A failure already captured is not stored twice. Every failure, stored or skipped, is also logged for `hippo failures`: the session, the tool and hashes of the error, never its text. A hash is not anonymous, since anyone who guesses an error's text can check it against the hash. The log keeps 90 days. `hippo hook install claude-code` installs the same hook, so both install routes behave alike.

### Working state and memories across compaction

The `PreCompact` hook runs `hippo pre-compact` to record the compaction, snapshot the working state and ask the summariser to end its summary with a "Memories for hippo" list. After compaction, `hippo compact-resume` puts that snapshot back into context, and `hippo post-compact` (the `PostCompact` hook) saves the list as memories and tells you how many. These memories fade like any other, and a `Rule:` item is pinned. `hippo sleep` finishes any save a busy store delayed.

### Save when a reply ends

The `Stop` hook runs `hippo session-end --turn --runtime claude-code`. A detached worker saves what you typed since the last save, so a chat that dies keeps it. The hook is `async`, so Claude Code does not wait for it, and it calls no model. It needs a `hippo` command as new as the plugin: hippo 3.44.0 and older take the call for VS Code's and run a whole close after each reply.

### Sleep at session end

The `SessionEnd` hook runs `hippo session-end`, which starts a detached `hippo sleep` and `hippo capture --last-session` and writes their output to `~/.hippo/logs/last-sleep.log`. The next session start prints that log through `hippo last-sleep` on stderr, so the log stays out of the model's context. To see what was consolidated, start `claude --debug` and read `~/.claude/debug/<session-id>.txt`. When the last sleep failed or a compaction summary was set aside, you see one line on screen that points you to `hippo doctor`.

### MCP tools

The plugin's `.mcp.json` starts `hippo mcp` as the MCP server `hippo-memory`, so Claude can call `hippo_recall`, `hippo_context`, `hippo_remember` and the other hippo tools directly.

### Read-only mode

Start Claude Code with `HIPPO_READ_ONLY=1` to use a store without changing it, for example in the test phase of a benchmark. Recall, context, the prompt hook and the MCP read tools answer as before and write nothing. `hippo_remember`, `hippo_outcome`, `hippo_learn`, `hippo_resolve` and `hippo_share` return `read-only: not saved (HIPPO_READ_ONLY=1)`. The capture, compaction and session-end hooks log one line and do nothing, so no sleep starts.

### Memory skill

Use `/hippo-memory:memory` to manually invoke the memory skill, or Claude will auto-invoke it based on context.

## Plugin Structure

```
claude-code-plugin/
  .claude-plugin/
    plugin.json          # Claude Code manifest
  plugin.json            # Agent Plugins 1.0 manifest (VS Code, Copilot CLI)
  skills/
    memory/
      SKILL.md           # Memory skill (auto-invoked)
  hooks/
    hooks.json           # SessionStart, UserPromptSubmit, PreCompact, PostCompact, PostToolUseFailure, PostToolUse, Stop, SessionEnd
  com.github.copilot/
    hooks/
      hooks.json         # Copilot hooks: sessionStart, postToolUseFailure, preCompact, PreCompact, agentStop, sessionEnd
  scripts/
    hook.mjs             # Runs one hippo hook verb, always exits 0
    mcp.mjs              # Runs hippo mcp on the plugin's stdio
    spawn-hippo.mjs      # Starts hippo from PATH with no shell parsing
  .mcp.json              # Starts scripts/mcp.mjs as the hippo-memory MCP server (Claude Code)
  mcp.json               # The same server, for VS Code and the Copilot CLI
  README.md
```

## Model calls

Storing a memory makes no model call. The exception is `hippo sleep`, which also starts by itself after 50 new memories. It sends memory text to a model when `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` is set, and `{"extraction":{"enabled":false}}` in the store's `config.json` turns that off.

`{"smallModel":{"checkRecall":true}}` in a store's `config.json`, off by default, has the prompt hook send each prompt and up to 20 found memories, with secrets masked, to that model, which marks the memories that do not help.

`hippo rules build` sends the messages you typed, with secrets masked, through your own Claude Code to Anthropic, or to the provider your Claude Code is set up to use. It runs only when you type it.
