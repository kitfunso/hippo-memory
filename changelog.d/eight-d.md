### Fixed

- **`assemble` and `drill` keep to one project.** Both read this project's rows and the rows of no project, on the command line, over HTTP and over a local MCP server, as recall does. Add `--cross-project`, `cross_project=1` over HTTP or `cross_project: true` over MCP to read other projects; a shared store ignores it over MCP. HTTP takes `project` and `alias` as recall does. A project with its own store still reads the sessions it saved under an older folder name.
