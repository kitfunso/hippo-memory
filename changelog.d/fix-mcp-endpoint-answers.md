### Fixed

- **MCP clients get the answers the protocol asks for from `/mcp`.** A method other than POST now gets 405, not 404, so a client that first tries GET no longer shows an empty tool list. `ping` is answered, over HTTP and stdio. `initialize` agrees on 2025-11-25 or 2025-06-18 when the client offers it. A request with a protocol version header the server does not speak gets 400, and a web page served from another host gets 403. A proxy in front of the server must pass the `Host` header through for web clients.
