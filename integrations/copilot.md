# Hippo + GitHub Copilot

Hippo gives GitHub Copilot memory through a hooks file hippo owns, one `hippo` MCP server and a short set of instructions. Copilot sessions and VS Code's Local agent read different MCP and instruction files, so hippo writes to both:

| Surface | What hippo gives it |
|---------|---------------------|
| Copilot CLI, and Copilot sessions in VS Code | Session-start context, stored tool failures, a pre-compact snapshot, what you typed saved when a reply ends, capture and sleep when the session ends, the MCP server in `mcp-config.json` and the instructions block |
| VS Code's Local agent, which [goes away in February 2027](https://code.visualstudio.com/docs/copilot/customization/hooks) | Session-start context, a pre-compact snapshot, capture after every reply, the MCP server in the profile's `mcp.json` and the instructions file |

VS Code's Local agent has no session-end or tool-failure event. So hippo captures the chat after each reply instead, and stores no tool failures there.

## Install

```bash
hippo setup
```

Setup installs for Copilot when Copilot's home folder exists (`$COPILOT_HOME` when set, else `~/.copilot`), or when VS Code has a User folder. It looks for the Stable (`Code`) and Insiders (`Code - Insiders`) folders under `%APPDATA%` on Windows, `~/Library/Application Support` on macOS, and `$XDG_CONFIG_HOME` or `~/.config` on Linux. `VSCODE_APPDATA` and `VSCODE_PORTABLE` move them, as they do for VS Code. With only VS Code present, hippo creates `~/.copilot`, because [Copilot sessions in VS Code read their MCP servers](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration) and hooks from there. VS Code reads user hooks from `~/.copilot/hooks` alone, so a `$COPILOT_HOME` set elsewhere does not reach it. To install without the rest of setup:

```bash
hippo hook install copilot
```

`hippo init` installs the same files under the same rule, and names each file it wrote. VS Code alone is enough, also when nobody uses Copilot in it; `hippo hook uninstall copilot` removes what hippo wrote. `hippo init --no-hooks` and `HIPPO_SKIP_AUTO_INTEGRATIONS=1` leave Copilot out too.

All three write:

| File | What hippo puts there |
|------|-----------------------|
| `<copilot home>/hooks/hippo.json` | Six hook entries, in a file hippo owns |
| `<copilot home>/mcp-config.json` | A `hippo` entry under `mcpServers`; every other key stays |
| `<copilot home>/copilot-instructions.md` | A block between `<!-- hippo:start -->` and `<!-- hippo:end -->`; your own text stays |
| `<VS Code User>/mcp.json` | A `hippo` entry under `servers`; every other key stays |
| `<VS Code User>/prompts/hippo.instructions.md` | The same instructions, in a file hippo owns, with `applyTo: "**"` so VS Code attaches them to every chat |

Hippo writes the VS Code profile's `mcp.json` for the Local agent and `mcp-config.json` for the Copilot CLI.

Installing again changes no byte, and a `hooks/hippo.json` from an earlier hippo is rewritten to the current table. Start a new chat session after installing, since a running one does not pick up new hooks.

Hippo sets up VS Code's default profile only. When it finds profile folders under `<VS Code User>/profiles`, setup names them. To use hippo in a profile, copy the `hippo` server and `prompts/hippo.instructions.md` into that profile's folder.

## The hooks

`hooks/hippo.json` is the same on every machine:

```json
{
  "version": 1,
  "hooks": {
    "sessionStart": [{ "type": "command", "bash": "hippo context --pinned-only --include-recent 5 --format copilot", "powershell": "hippo.cmd context --pinned-only --include-recent 5 --format copilot", "timeoutSec": 30 }],
    "postToolUseFailure": [{ "type": "command", "bash": "hippo capture-error --runtime copilot", "powershell": "hippo.cmd capture-error --runtime copilot", "timeoutSec": 30 }],
    "preCompact": [{ "type": "command", "bash": "hippo pre-compact --runtime copilot", "powershell": "hippo.cmd pre-compact --runtime copilot", "timeoutSec": 30 }],
    "PreCompact": [{ "type": "command", "bash": "hippo pre-compact --runtime copilot", "powershell": "hippo.cmd pre-compact --runtime copilot", "timeoutSec": 30 }],
    "agentStop": [{ "type": "command", "bash": "hippo session-end --runtime copilot --turn", "powershell": "hippo.cmd session-end --runtime copilot --turn", "timeoutSec": 30 }],
    "sessionEnd": [{ "type": "command", "bash": "hippo session-end --runtime copilot", "powershell": "hippo.cmd session-end --runtime copilot", "timeoutSec": 30 }]
  }
}
```

- `sessionStart` loads your pinned memories, plus up to 5 recent ones, into the session as context. The Copilot CLI and VS Code both fire it.
- `postToolUseFailure` stores a failed tool call as an error memory, so the same mistake is easier to avoid next time. The Copilot CLI only.
- `preCompact` and `PreCompact` save a snapshot of the task before Copilot compacts the conversation. VS Code maps no camelCase `preCompact`, so `PreCompact` is there for it. The Copilot CLI may run both, so `pre-compact` skips a snapshot the same session saved in the last 10 seconds. Copilot has no post-compact hook to close a compaction record, so these save the snapshot alone.
- `agentStop` runs after each reply, and the payload says which host sent it. VS Code reads it as its `Stop` event (snake_case `hook_event_name: "Stop"`), and the hook captures the turns since the last reply, as [Capture after each reply](#capture-after-each-reply-in-vs-code) describes. The Copilot CLI sends camelCase keys with a `stopReason`. There a detached worker saves what you typed since the last save and writes the chat's handoff; the memories from the agent's words and the sleep wait for `sessionEnd`. Both need a `.jsonl` transcript path and a session id, else the hook does nothing.
- `sessionEnd` runs `hippo sleep` and captures what no reply save has read. The Copilot CLI only. With no `--log-file`, `session-end --runtime copilot` logs to `~/.hippo/logs/copilot-sleep.log`.

Each hook may take up to 30 seconds, so a busy computer does not cut it off. The first message of a session can wait that long for `sessionStart`, a failed tool call for `postToolUseFailure`, each reply for `agentStop`, and a compaction or the end of a session for its hooks. A normal moment takes as long as hippo itself. `hippo hook install copilot` rewrites the file of an earlier hippo.

Each hook has a `powershell` form that runs `hippo.cmd`, because on Windows a PowerShell execution policy can block npm's `hippo.ps1`. No command names a path, so nothing in them has to be quoted for bash or PowerShell.

Copilot and VS Code run every file in the `hooks` folder, so hippo keeps to its own `hippo.json` and never edits a hooks file of yours.

## Capture after each reply in VS Code

After each reply, the `agentStop` hook starts a detached worker and exits, so the chat does not wait on capture. The worker:

- reads the chat's transcript, `<VS Code User>/workspaceStorage/<id>/github.copilot-chat/transcripts/<session id>.jsonl`, and captures only the turns after the last reply it read. Its place is kept in `~/.hippo/sessions/<session id>.cursor.json`.
- runs `hippo sleep` only when the store reaches its auto-sleep threshold (`autoSleep.threshold` in the store's `config.json`, 50 new memories by default), and never when `autoSleep.enabled` is false.
- keeps one handoff per chat, rewritten after each reply, and leaves the chat's snapshot open for the next compaction.
- logs to `~/.hippo/logs/copilot-sleep.log`, which starts afresh after each reply but keeps the last lines of saves that failed.

One worker runs per chat at a time. A reply that lands while one is running is queued for it, so the last reply is never dropped. A worker that died leaves a lock naming its process, and the next reply clears it. Windows reuses process ids, so a lock older than 15 minutes is cleared too.

VS Code says its transcript format is not a stable hook API and can change between releases. If a release changes it, capture and the snapshot can find nothing until hippo is updated. Session-start context and the MCP tools do not read the transcript.

## The MCP server and the instructions

Copilot shows the model nothing a hook prints on each prompt, so recall during a task goes through hippo's MCP tools. Setup adds this under `mcpServers` in `mcp-config.json` (with `hippo.cmd` as the command on Windows):

```json
"hippo": { "type": "local", "command": "hippo", "args": ["mcp"], "env": {}, "tools": ["*"] }
```

The Local agent reads its servers from VS Code's `mcp.json`, under a `servers` key. Setup adds this there:

```json
"hippo": { "type": "stdio", "command": "hippo", "args": ["mcp"] }
```

The instructions ask the agent to call `hippo_recall` at the start of each task and `hippo_remember` while it works, whenever it learns something that should outlive the session. In `copilot-instructions.md`, hippo replaces its block only when it holds the exact Copilot text this or an earlier hippo wrote. So a block from an older hippo gets the current text. A block you edited, or another agent's block in the same file, stays as it is, and setup prints one line saying so. A start marker with no end marker leaves the file unchanged, with a line asking you to fix the markers. In VS Code, `prompts/hippo.instructions.md` is written when it is missing or holds an older hippo text. A copy you edited stays.

Hippo leaves an MCP config as it is, and prints the entry to add by hand, when the file has comments or is not valid JSON. VS Code allows comments in `mcp.json`, and hippo does not rewrite a file with comments. When the file cannot be read or written at all, setup prints the system's error and still installs the rest. Hippo also never replaces or removes a `hippo` entry it did not write, and setup prints a line saying so. An entry is hippo's only when it holds just the keys and values setup writes. So one with your own `env`, its own tool list or any other key is yours.

## VS Code versions, Claude Code hooks and exit codes

Hooks need VS Code 1.109.3 or later with `chat.useHooks` on, which is the default. Older versions get the MCP server and the instructions file only. See [VS Code's hooks docs](https://code.visualstudio.com/docs/copilot/customization/hooks).

With `chat.useClaudeHooks` on, which is off by default, VS Code also runs the hooks in `~/.claude/settings.json`. So if you use hippo with Claude Code, its PreCompact hook then fires in VS Code chats too. That hook spots a VS Code transcript path. When `~/.copilot/hooks/hippo.json` exists, it leaves the chat to the Copilot hook and does nothing. Without it, it saves the snapshot alone. It opens no compaction record, since VS Code sends no PostCompact to close one. It prints no instructions for the summariser, since VS Code does not read that text.

VS Code treats exit code 2 from a hook as a blocking error and shows any other non-zero code as a warning. `pre-compact` and `session-end` exit 0 even when they fail, and log why, so they never block a reply or a compaction.

An organisation can switch off MCP servers and hooks for Copilot in VS Code with the `ChatMCP` and `ChatHooks` policies. With those off, neither hippo's tools nor its hooks run, whatever the files say.

## The agent plugin

`extensions/claude-code-plugin` is also an Agent Plugins 1.0 plugin. VS Code and the Copilot CLI load it from `.claude-plugin/marketplace.json`, the same file Claude Code reads. It brings the same hooks as `hippo hook install copilot` and its own MCP server, `hippo-memory`. Unlike `hippo hook install copilot`, the plugin adds nothing to `~/.copilot/hooks/`, `mcp-config.json` or `copilot-instructions.md`. [Which store the plugin uses](#which-store-the-plugin-uses) names the store its tools use. The plugin holds these files:

| What | File in the plugin |
|------|--------------------|
| Manifest | `plugin.json` |
| Hooks | `com.github.copilot/hooks/hooks.json`, the same six entries as `hooks/hippo.json` above |
| MCP server | `mcp.json`, which starts `scripts/mcp.mjs` as the server `hippo-memory` |
| Skill | `skills/memory/SKILL.md` |

The plugin runs the `hippo` command it finds on `PATH`. It does not install the CLI.

Install it in the Copilot CLI:

```bash
copilot plugin marketplace add kitfunso/hippo-memory
copilot plugin install hippo-memory@hippo-memory
```

Install it in VS Code, in the chat box:

```
/plugin marketplace add kitfunso/hippo-memory
/plugin install hippo-memory@hippo-memory
```

### For a whole organisation

An admin adds this to the enterprise `managed-settings.json`, next to any settings already there:

```json
{
  "extraKnownMarketplaces": {
    "hippo-memory": { "source": { "source": "github", "repo": "kitfunso/hippo-memory" } }
  },
  "enabledPlugins": { "hippo-memory@hippo-memory": true },
  "allowManagedHooksOnly": true
}
```

GitHub's page "Managing plugin marketplaces and plugins with enterprise-managed settings" says `extraKnownMarketplaces` makes a marketplace available to enterprise members, and `enabledPlugins` set to `true` requires a plugin to be enabled. GitHub's hooks reference says `allowManagedHooksOnly: true` allows only enterprise-managed hooks and the hooks of plugins that a managed `enabledPlugins` entry requires. It blocks user hooks, repository hooks, and the hooks of plugins a user enabled. By those two pages, the plugin's hooks are then the only hippo hooks that run in the Copilot CLI.

The admin also puts the `hippo` CLI and Node 22.16 or later on every machine with device management. Without the CLI, the MCP server prints its install line and each hook prints a warning.

### When the organisation lists allowed MCP servers

Nobody has tried this part with an organisation account. It comes from GitHub's page "Enterprise managed settings", as it stood on 30 December 2026.

`allowedMcpServers` in the same `managed-settings.json` lists the MCP servers that may run. Once the key is there, Copilot blocks every server that no entry matches, hippo or not, except its built-in ones. So add these entries to the list your organisation has:

```json
{
  "allowedMcpServers": [
    { "serverUrl": "https://hippo.example.com/mcp" },
    { "serverCommand": ["hippo", "mcp"] },
    { "serverCommand": ["hippo.cmd", "mcp"] }
  ]
}
```

- `serverUrl` allows a team's own `hippo serve` by its address. Put your host in it and keep `/mcp`. It can hold a `*` for subdomains or after a path prefix, such as `https://hippo.example.com/*`. It matches remote servers only.
- `serverCommand` allows the local server that `hippo hook install copilot` writes: `hippo mcp`, and `hippo.cmd mcp` on Windows. The command and each argument must be the same, and it takes no wildcards. A member who starts hippo another way, such as `npx -y hippo-memory mcp`, needs an entry with that command. It matches local servers only.
- None of these entries matches the server of the plugin above, which starts `node` with a path in the plugin's folder. The page says that the Copilot CLI still runs the servers of managed plugins when device management sets `allowManagedMcpServersOnly` to `true`, and does not say what happens without that key. Do not allow the plugin's server by `serverName`: GitHub warns that users choose server names, so such an entry allows any server with that name.

Each entry holds one of these three keys. A match in `deniedMcpServers` wins over a match here. When more than one settings source has an `allowedMcpServers` list, a server must be on each of them. With no list at all, every server may run that `deniedMcpServers` does not name.

The page marks the key as supported in the Copilot CLI, VS Code, the GitHub Copilot app, JetBrains IDEs and Copilot's cloud sandbox, and as not supported in Copilot on GitHub Actions. It does not apply to servers in a repository's custom agent profiles.

### When the user hooks file is also there

A developer who also has `~/.copilot/hooks/hippo.json` gets each event twice, as with any two hooks files that both run hippo. Session start adds two context blocks, joined by a blank line, and every capture runs twice. Nothing is lost. Two MCP servers also run: the user entry `hippo` and the plugin's `hippo-memory`.

Two fixes:

- `allowManagedHooksOnly: true` in the managed block lasts. The Copilot CLI then runs no user hooks, whatever `hippo init` writes. The Copilot CLI hooks reference and the VS Code agent plugin reference both describe the setting. It also blocks repository hooks and the hooks of a plugin a user enabled by hand. It does not enable the plugin, so the block keeps `enabledPlugins`. `strictPluginOnlyCustomization` with `"hooks"` is the narrower block: it stops standalone user and repository hooks and lets plugin hooks run.
- `hippo hook uninstall copilot` removes the user hooks file, hippo's server in `mcp-config.json`, the instructions block, and hippo's server and `prompts/hippo.instructions.md` in each VS Code User folder. It lasts only until the next `hippo setup`, `hippo init` or `hippo init --scan ~` writes them again. `hippo init --no-hooks` and `HIPPO_SKIP_AUTO_INTEGRATIONS=1` leave them out.

Neither managed setting removes the user MCP entry. Only `hippo hook uninstall copilot` does.

VS Code delivers the plugin's MCP server with the plugin, so do not copy it into `mcp.json`. Run `hippo hook uninstall copilot` once the plugin is on, to drop the duplicate `hippo` entry.

### Which store the plugin uses

The plugin's MCP server starts in the plugin's folder, which has no store. For each tool call, hippo picks the store in this order:

1. A store in or above the folder the server started in. Hippo does not ask for roots.
2. The store the client's roots lead to. When the client declares roots, hippo asks for them with `roots/list` and looks for a `.hippo` folder in or above each root. Roots that lead to one store use it, and that store serves the whole window, also for a root with no store. Paths that reach one store through a symlink or junction count once. A call waits up to 2 seconds for the answer. A call that gets none in that time uses the global store, and the next call uses the answer once it has come. A store a root gains later is found on the next call.
3. Roots that lead to two or more stores get a tool error that names each project and asks you to open one project per window. The call saves and reads nothing. Roots of two or more projects get the same error when none of them has a store.
4. The global store, when the client sends no roots, the roots are of one project with no store, or the answer is an empty list or an error. For roots of one project, hippo reads the notes of that project and the notes of no project; for a folder of no project it reads every note. A note that `hippo_remember` saves goes to every project, as its reply says. An error answer is not kept, so the next call asks again.

The git folder is the root that holds the store, or else the first root that leads to it, or with no store a root of the one project; a root that names a file counts as the folder that holds it. `hippo_learn` reads that folder's git history, and `hippo_context` builds its automatic query from that folder's git state.

Copilot CLI 1.0.114 declares no roots capability and starts the plugin's MCP server in the plugin folder, so in the CLI the plugin's MCP tools save to the global store (`HIPPO_HOME`, by default `~/.hippo`). The hooks save to the project's store, which they find from the `cwd` in each hook payload. The `hippo` MCP entry that `hippo hook install copilot` writes starts in the project folder, so its tools use the project store.

### What Copilot runs

Copilot's hooks reference says command hooks on `userPromptSubmitted` have their output dropped, and that `sessionStart` uses only `additionalContext`. It lists no `PostCompact` event. So in Copilot, memories reach the model at session start and through recall, not on each prompt, and a compaction saves a snapshot and no post-compact list.

## Uninstall

```bash
hippo hook uninstall copilot
```

This removes `hooks/hippo.json`, and the `hippo` entry in `mcp-config.json` when hippo wrote it. It removes the block in `copilot-instructions.md` when that holds a Copilot text this or an earlier hippo wrote. Only the block and one line break next to it go; the rest of the file keeps its bytes, line endings included. An instructions file left with nothing but whitespace is deleted. In each VS Code User folder it removes the `hippo` entry under `servers` when hippo wrote it. It removes `prompts/hippo.instructions.md` when that still holds a hippo text unchanged. Your other hooks files, MCP servers and instructions stay.

Run it before `npm uninstall -g hippo-memory`. The hooks call `hippo`, so once the command is gone each one fails, and VS Code shows a warning after every reply.

## Status

The install and uninstall steps are covered by `tests/hooks/copilot-setup.test.ts`, and the hook commands by the other `tests/**/copilot-*.test.ts` files and `tests/capture/session-worker.process.test.ts`. Hippo's user hooks file ran live in Copilot CLI 1.0.114 on Windows: the context block at session start, tool-failure capture, the pre-compact snapshot and session-end capture. `docs/integrations/agent-inventory.json` lists the Copilot CLI checkpoint before loss as `shipped` and its lessons before loss as `planned`, and VS Code agent mode as `shipped`.

The plugin's manifest, MCP file and hooks file are covered by `tests/hooks/agent-plugin-manifest.test.ts` and `tests/hooks/claude-code-plugin-hooks.test.ts`, and its store choice and git folder through roots by `tests/mcp/stdio-roots.process.test.ts`. In Copilot CLI 1.0.114 on Windows, `copilot plugin marketplace add` and `copilot plugin install hippo-memory@hippo-memory` list the plugin at 0.8.0, with the MCP server `hippo-memory` and the skill `memory`. With the plugin alone, the CLI runs its sessionStart, postToolUseFailure, preCompact, agentStop and sessionEnd hooks and no Claude Code hook: one context block at session start, one capture per tool failure and one snapshot per `/compact`.
