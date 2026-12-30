# Hippo + Cursor Integration

The hippo-memory Cursor plugin (`extensions/cursor-plugin`) installs the rule and MCP server below for you. Use this page for a setup without the plugin.

Add this to `AGENTS.md` in the project root. Cursor reads that file as an alternative to `.cursor/rules`, and its rules docs no longer mention `.cursorrules`. Cursor gets this instruction block and hippo's memory tools over MCP. Neither saves a chat by itself; [the hooks](#save-a-chat-while-it-runs) do.

---

## AGENTS.md snippet

```
## Memory System (Hippo)

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.
Unused memories fade, each recall keeps one longer, and errors last twice as long.

### Before each task

Check what the project remembers about this area:

  hippo recall "<describe the task>" --budget 2000

Read the output. These are things worth knowing before you start.

### When you learn something

If you discover something non-obvious about this codebase, an API, or a workflow:

  hippo remember "<the insight>"

Keep it to one or two sentences. Concrete. Specific.

### When you hit an error

If something fails unexpectedly:

  hippo remember "<what failed and why>" --error

The --error flag doubles the half-life, so the lesson lasts twice as long.

### After each task

Report whether the recalled memories were useful:

  hippo outcome --good    # they were relevant and helpful
  hippo outcome --bad     # they were wrong or off-topic

Good marks make a memory last longer, and bad marks make it fade faster.

### When a stored fact is no longer true

  hippo supersede <id> "<the new fact>"

The old memory leaves recall but stays on record.

### If .hippo/ doesn't exist

  hippo init

Then start remembering.
```

---

## Setup

1. Install Hippo globally: `npm install -g hippo-memory`
2. In your project root: `hippo init` (patches `AGENTS.md` if the project has one; it never creates the file)
3. Run `hippo hook install cursor`. It adds the block to `AGENTS.md` if the file exists, and hippo's hooks to `~/.cursor/hooks.json`. You can also add the snippet above to `AGENTS.md` yourself
4. Add hippo to `.cursor/mcp.json` for the memory tools:

   ```json
   {
     "mcpServers": {
       "hippo-memory": {
         "command": "hippo",
         "args": ["mcp"]
       }
     }
   }
   ```

   With no global install, `"command": "npx", "args": ["-y", "hippo-memory", "mcp"]` works too. The [MCP server docs](../extensions/mcp/README.md) list all 13 tools.
5. To review notes with your team, commit the markdown files in `.hippo/`. A teammate's `hippo init` reads them in; run it again after a `git pull` to read the new ones. For one live memory, use `hippo serve`. `.hippo/.gitignore` leaves out the database, which holds what you typed, and the files each machine keeps for itself. To track no memory in git, add `.hippo/` to `.gitignore`.

Older hippo versions wrote their block to `.cursorrules`. `hippo hook uninstall cursor` removes it from there. In `AGENTS.md` it removes only Cursor's own unedited block; a block written for Codex or another agent stays, since Cursor reads it too, and so does an edited block, since hippo cannot tell whose it is. If that took Cursor's block out of `AGENTS.md`, run `hippo hook install cursor` to put it back.

## Save a chat while it runs

`hippo hook install cursor` or `hippo setup` adds three hooks to `~/.cursor/hooks.json`. The Cursor plugin and `hippo init` do not add them.

| Cursor event | What hippo does |
|---|---|
| `beforeSubmitPrompt` | keeps your message and saves the rules and facts in it |
| `afterAgentResponse` | keeps the agent's reply and saves the decisions in it |
| `preCompact` | saves a snapshot of the task before Cursor shortens the chat |

Sending a message can wait at most 15 seconds for hippo, when the computer is busy. The two other hooks may take 30 seconds. A normal moment takes as long as hippo itself.

The hooks follow Cursor's hooks page of 30 December 2026. **Nobody has watched them run in a signed-in Cursor yet.** Each run adds one line to `~/.hippo/logs/cursor-hooks.log`, so send two messages and look there. No new line means that Cursor did not run the hook, or that the hook could not start hippo.

- **Your prompt always goes through.** The hook answers `{"continue":true}`, also when it cannot read what Cursor sent. The save runs in a separate process after that, and logs to `~/.hippo/logs/cursor-sleep.log`.
- **Where the text waits.** Each message goes to `~/.hippo/sessions/<chat id>-<folder>.turns.jsonl`, which only you can read. Secrets and mail addresses are masked before the text is written there. `hippo sleep`, which the daily run starts too, deletes a chat's file 30 days after its last message. If you remove hippo before that, delete the folder yourself. A message over 256 K characters is cut.
- **Which project.** The chat's first workspace folder, or the global store when that folder has no store. A chat that moves to another folder starts a new file, so no text moves with it. With no folder open, or no store at all, nothing is saved.
- **Saved once.** An event that Cursor sends twice is kept once.
- **A busy store.** The next message in the chat saves what the last one could not.

Limits:

- Cursor waits only a short time for its hooks to load, so the first message after a start can be missed.
- Cursor can also run the hooks in Claude Code's `settings.json`. When hippo's Cursor hooks are in, `hippo session-end` and `hippo pre-compact` skip a call that carries `cursor_version`, and say so in the log.
- A message that another hook of yours blocks is still kept.
- No Cursor event closes a chat's snapshot, so it stays until its age limit.
- The mask errs on the safe side. The value after a flag such as `--private-key`, or a long name in backticks after "the API key is", can be masked too.
- Cursor's terminal UI and its cloud agents read other files, so these hooks do not cover them.
- `capture.userMessages: false` stops the whole typed messages in the store, not the file above, since rules and decisions are read from it.
- On Windows a hook started through PowerShell can stay open until the save ends. Cursor may then wait for it: up to 15 seconds for a prompt and 30 for a reply. Nobody has timed this in Cursor.
- On Windows Cursor pipes the text to the hook through PowerShell. Nobody has checked there that a letter such as `é` arrives whole.

`hippo hook uninstall cursor` takes out hippo's three hooks and leaves yours.

## Bring your Cursor rules

```bash
hippo import --cursor .cursor/rules --dry-run
hippo import --cursor .cursor/rules
```

The import reads every `.mdc` and `.md` file under `.cursor/rules`, and an older single `.cursorrules` file, and turns them into memories your other agents can recall. Run the dry run first to see what it would add.

## Token budget guidance

| Task type | Suggested budget |
|-----------|-----------------|
| Quick fix | `--budget 1000` |
| Feature work | `--budget 2000` |
| Full session | `--budget 4000` |
| Big refactor | `--budget 6000` |

Adjust based on how much context you want injected before starting work. The budget counts
everything recall prints, headings and tags included.
