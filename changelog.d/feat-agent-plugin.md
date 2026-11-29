### Added

- **One hippo agent plugin for Claude Code, VS Code and the Copilot CLI.** `extensions/claude-code-plugin` is now also an Agent Plugins 1.0 plugin. A root `plugin.json`, `mcp.json` and `com.github.copilot/hooks/hooks.json` (the hooks `hippo hook install copilot` writes) sit beside the Claude Code files, which do not change. VS Code and the Copilot CLI load it from `.claude-plugin/marketplace.json`, and an admin can turn it on for every developer through managed settings. The plugin is now at 0.8.0. `integrations/copilot.md` has the install steps, the managed-settings block, and the double run when `~/.copilot/hooks/hippo.json` is also present, with its two fixes.

### Changed

- **`hippo mcp` finds the project store through the client's roots.** When the folder it starts in has no store and the client declares roots, it asks for them with `roots/list` and uses the first root that has a `.hippo` folder. It waits up to 2 seconds for the answer, then uses the global store. A client that declares no roots behaves as before.
- **`hippo mcp` no longer answers a JSON-RPC response frame with Invalid Request.** A frame with an id and a result or an error answers a request hippo sent, or is dropped when hippo sent none. A frame with an id and a method that is not a string still gets Invalid Request.
