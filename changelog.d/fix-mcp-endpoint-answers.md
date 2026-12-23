### Fixed

- **MCP clients get the answers the protocol asks for from `/mcp`.** A method other than POST now gets 405, not 404, so a client that sends a GET before it lists the tools no longer shows an empty tool list. `ping` is answered, over HTTP and stdio. `initialize` agrees on 2025-11-25 or 2025-06-18 when the client offers it. A request with a protocol version header the server does not speak gets 400.
