### Fixed

- **An MCP tool on your machine names the fault.** A broken `config.json` gave only "internal server error" and an id. Over HTTP the reply still holds only the id.
- **An MCP call with null for an empty option works.** Some tools send null for each option they do not use, and hippo refused the whole call.
- **`hippo audit list --since` reads a date in words or with a time zone.** Such a date gave a wrong or empty list and no error.
- **`hippo serve` on a port in use says what to do.** It ended with a raw Node error. The line now names `--port`.
- **The CLI finds a server without TLS that listens on every address.** The first command deleted the file that names the running server, so a second server could start on the same store. Commands such as `hippo forget` now go through that server, so a memory that another person wrote needs that person's key or an admin key. When your terminal has no `HIPPO_API_KEY` and another `HIPPO_TENANT` than the server, or none beside a server that has one, the CLI writes to the store itself, under your tenant. With `HIPPO_REQUIRE_SERVER=1` it stops with an error instead. Restart a server that an older version started.
- **`hippo forget` works on a memory with no writer while `hippo serve` runs.** The server refused the key in `server.key`, which the CLI sends. It also refused an archive, a supersede and a pin of such a memory.
- **A key of another server is named as the reason of a refusal.** With `HIPPO_API_KEY` set for a team server, a local server refused each write with only "invalid api key".
- **A write names a server that still runs an older version.** After an upgrade the old server kept taking the writes and dropped options that it did not know.
