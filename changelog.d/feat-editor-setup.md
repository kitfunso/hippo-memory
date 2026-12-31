### Added

- **`hippo setup` and `hippo init` now set up Zed, Cline and Warp.** Each gets the `hippo` MCP server in its own file when its folder exists, and `hippo hook install zed|cline|warp` writes it for one tool. Comments and trailing commas in Zed's settings stay as they are, and `hippo hook uninstall` gives a file that had settings back as it was. Nothing saves a chat in these tools by itself: the agent calls `hippo_remember`, or you run `hippo remember`.

No ledger row: the settings-file faults mended on this branch were in the new, unreleased setup code.
