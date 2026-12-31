### Fixed

- **`hippo init` now says when it reads in memory files that name no company.** A memory file with no `tenant_id` line, written by hand or brought by `git pull`, goes to the company `default`. Init said nothing. In a store that holds more than one company it now names up to five of those files, counts the rest, and says how to save one under its own company. Init reads in the same files as before. A store of one company prints what it printed before. Files of `default` that hippo wrote have no such line either, so init names them too.
- **What this does not cover.** A store that holds no memories yet, as after a fresh clone, reads in the memory files without this message. A file with an empty `tenant_id:` value is not named: hippo reads it as a company with an empty name, not as `default`.
- **For store authors:** `folderFiles.importNew` now returns `{ landed, noTenant }` instead of a number.
