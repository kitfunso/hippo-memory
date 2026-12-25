### Fixed

- **A path under a usual folder such as `/home`, `/etc` or `/opt` after "private key is", `secret:` or `--password` stays in the memory.** Hippo hid `/home/deploy/keys/prod42` as if it was the key; a path under another folder, or a key that only starts with a slash, is still hidden.
