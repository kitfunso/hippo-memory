### Fixed

- **The recall line about other projects says when to look there.** `hippo recall`, `hippo explain` and the MCP recall tool give a count when matches of other projects stay out. The line now says that they can belong to another client, and to add `--cross-project` (or `cross_project: true`) only when the user asks for another project. Before, agents added it by themselves.
