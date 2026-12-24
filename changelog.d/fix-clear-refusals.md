### Fixed

- **A refused scope says who can use it.** A restricted scope now names the two ways in, an admin key or a grant from an admin, and a personal scope says that only its owner can use it.
- **A `--server` write that may have landed now says to check on the server.** Before, `promote --server` and `quarantine --server` said `Not retrying locally`, though they never retry locally.
- **A `--server` address that answers with a web page is named as not a hippo server.** Before, hippo said that the write may already have been applied.
- **A Slack token that a request header cannot carry is refused by name.** The error no longer holds the token, and the command exits with code 2.
- **A server name with several addresses that all fail now says "cannot reach".** Before, it could say that the write may have been applied.
- **A Slack import that cannot look up its channel names the cause.** Before, it said only `fetch failed`.
- **A failed `gmake` or `mingw32-make` keeps the same note as `make`.** Their closing lines no longer count as the error.
- **A tag such as `SOURCE:SLACK` no longer counts as the connector tag `source:slack`.** The built-in store now agrees with a Postgres store.
