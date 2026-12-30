# Hippo Memory for Cursor

One memory for every agent you'll ever use. Hippo writes what you teach a coding agent into a store in your repo, and your other agents read that same store.

## What it adds

- **MCP server.** `mcp.json` starts `npx -y hippo-memory mcp`, which gives the agent hippo's 13 memory tools. You need Node.js 22.16 or later.
- **Rule.** `rules/hippo-memory.mdc` always applies. It tells the agent to call `hippo_context` at the start of a task, `hippo_remember` when it learns something or hits an error, and `hippo_outcome` at the end.

The plugin has no hooks: the agent calls the tools itself, as the rule tells it to. To save what you and the agent say while a chat runs, install hippo with `npm install -g hippo-memory` and run `hippo hook install cursor`. That adds three hooks to `~/.cursor/hooks.json`; `integrations/cursor.md` in this repo says what they keep and where.

## Store

Memories are stored on your machine. After 50 new memories the server runs a sleep by itself. That sleep sends memory text to a model when `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` is set, and `{"extraction":{"enabled":false}}` in the store's `config.json` turns it off.

If the project has no store, the MCP server makes a global store in `~/.hippo`. To keep the store in the repo, run this once in the project root:

```bash
npx -y hippo-memory init
```

Run this way, `init` adds no hooks and no daily run, since both need `hippo` on `PATH`. For those, run `npm install -g hippo-memory` and `hippo init`.

## Test it locally

1. Copy this folder to `~/.cursor/plugins/local/hippo-memory`.
2. Run **Developer: Reload Window**.
3. Open **Customize** and check that the `hippo-memory` rule and MCP server are there.

## Other routes

`integrations/cursor.md` in this repo shows the `AGENTS.md` block and the `.cursor/mcp.json` entry, for a setup without the plugin.
