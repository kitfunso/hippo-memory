### Security

- **The Node compile cache stays in a folder only your account can open.** On Linux and macOS, `bin/hippo.js` keeps the cache in `hippo-compile-cache-<uid>` under the temp folder, made with mode 700, and turns the cache off when that folder is not yours or other accounts can open it. Before, it used the shared `node-compile-cache` folder, which another account could fill first. `NODE_COMPILE_CACHE` and `NODE_DISABLE_COMPILE_CACHE` work as they do in Node.

### Fixed

- **The MCP Docker image starts again.** `deploy/mcp/Dockerfile` now runs the rolldown step of `npm run build`, so the image has `dist/bundle` and answers `initialize`; before, it stopped with a missing-build error. A test fails when the image skips a compile step of `npm run build`.
- **A program that bundles the hippo-memory API loads it again.** hippo finds its own `package.json` only when a command needs it, so a bundle with its own package name no longer throws on import.
- **`bin/hippo.js` names a missing package.** It prints the missing-build line only when the missing file is inside `dist/bundle`, and shows any other missing module as Node reports it.
- **The bundle keeps the prompt hook's modules in `core.js` when `npm run build` runs from a Windows junction or in watch mode.**
- **`npm run build` checks the start path the package ships, and starts no embedding model.** The start check now also runs each flag and verb through `bin/hippo.js` and counts the bundle files and builtins they load. Its hook row turns embeddings off before it seeds a memory.
