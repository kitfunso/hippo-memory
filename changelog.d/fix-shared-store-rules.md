### Fixed

- **The duplicate pass keeps each person's copy of a note.** When two people save the same text on a shared store, both notes stay. Copies with the same owner, and copies with no owner, are folded as before.
- **On a shared store, only the connectors and importers set where a note came from.** `hippo remember`, `hippo supersede`, `hippo_remember` and `POST /v1/memories` refuse a tag that starts with `source:`, and a reference that starts with `slack://` or `github://`, with one sentence (a 400 over HTTP). A local store takes both as before. Over MCP the refusal has the code -32603.
- **Copies of one text take one place in recall and context.** A page fills with different texts when several people saved the same one. A personal copy and an open copy both show, so "only you can see this" never names a text that the team reads.
- **`hippo_status` counts what its caller can read.** Private notes and conflicts of other people no longer change the numbers.
- **The graph caps the rows that its reader can see.** A hidden row no longer takes a place under the limit, and `truncated` is true only when readable rows were left out.
- **A key revoked during a slow request body ends that request.** When a body takes over 1 second to arrive, hippo looks at the key again, and a sign-in resolver is asked a second time. The prompt hook route is the exception: it does not look again.
- **A key made through a sign-in always has an end date.** An admin who signed in and asks for `noExpiry` gets a 400 and one sentence. `hippo auth create --no-expiry` on the host works as before.
- **Hippo starts git with `core.fsmonitor=false`.** A file monitor in a folder's git config no longer runs when hippo reads the state of the folder. Hippo also passes `--no-optional-locks`, so it does not rewrite the git index.
- **Error replies, log lines and `dlq list` print on one line.** A line break or a tab becomes a space, other control characters are left out, and a text over 4,096 characters is cut.

- **If you write your own store:** `memoryStatus` takes a fourth argument, the reader, and counts only what that reader can read. Graph reads keep the rows the reader can see before they apply the limit.

### Added

- **`hippo remember` says when a folder has two project names.** If the id in `.hippo-project.json` is not the repository name of the `origin` remote, one line on stderr names both, once for each folder.
- **`hippo remember --scope private:<x>` says that the scope is not private.** It prints one line on stderr and saves the note.
