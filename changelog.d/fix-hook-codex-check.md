### Fixed

- **The prompt hook starts about 30 ms sooner.** Each hippo call loaded the installer half of the bundle, and with it Node's HTTP client, only to look for a Codex wrapper. It now looks for the wrapper's metadata file first, so `hippo context` for each prompt took 134 ms in place of 165 ms on a store of 1,000 notes. These times are without the search by meaning.
