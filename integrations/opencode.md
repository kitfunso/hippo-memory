# Hippo + OpenCode Integration

Four integration methods, from easiest to most powerful.

---

## 1. Auto-install (recommended)

```bash
hippo setup
```

Detects OpenCode at `~/.config/opencode/` and installs a plugin at `~/.config/opencode/plugins/hippo.ts`:

- When a session goes idle, the plugin runs `hippo session-end`. This spawns a detached child that runs `hippo sleep` once 50 new memories are in (`autoSleep.threshold`), so the TUI teardown cannot SIGTERM it mid-consolidation. OpenCode passes no transcript, so hippo does not read OpenCode's conversation.
- When a session is created, the plugin runs `hippo last-sleep`.

To install manually: `hippo hook install opencode`. To also patch `AGENTS.md` in a project, run `hippo init` inside the project.

---

## 2. MCP Server

Add hippo as an MCP server in your OpenCode config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "hippo-memory": {
      "type": "local",
      "command": ["hippo", "mcp"]
    }
  }
}
```

This exposes 13 tools, listed in the [MCP server README](../extensions/mcp/README.md#tools).

---

## 3. Skill (progressive discovery)

Create a skill so the agent can invoke hippo recall on demand when stuck:

```bash
mkdir -p .opencode/skills/memory
```

Create `.opencode/skills/memory/SKILL.md`:

````markdown
---
name: memory
description: Search project memory for past errors, decisions, and lessons when stuck or hitting repeated failures
---

# Memory Recall

When you're stuck, repeating yourself, or hitting unexpected errors, search project memory:

```bash
hippo recall "<describe what's going wrong>" --budget 2000 --why
```

When something goes wrong:

```bash
hippo remember "<description of what went wrong>" --error
```

When you learn something that should outlive this session (leave out secrets and personal details):

```bash
hippo remember "<what you learned and why>"
```

When you make an architectural decision:

```bash
hippo decide "<decision>" --context "<why>"
```

After completing work:

```bash
hippo outcome --good
```
````

---

## Notes

- Hippo stores this project's memories in `.hippo/` in your project root. Sleep also copies high-value lessons to the global store in `~/.hippo/`, and `{"autoShareOnSleep":false}` in `.hippo/config.json` stops the copies. Commit the markdown files (`.hippo/.gitignore` leaves out the database, which holds what you typed), or gitignore the folder.
- `--budget 1500` is a good default. Increase for larger context tasks. The budget counts the whole printed block, headings and tags included.
- Run `hippo init` first if the project has no `.hippo/` yet.
- For global memory: `hippo init --global`
