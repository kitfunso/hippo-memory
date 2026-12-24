### Fixed

- **The duplicate pass keeps each person's copy of a note.** When two people save the same text on a shared store, both notes stay. Copies by one person, and copies with no owner, are folded as before.
- **Only the connectors and importers set where a note came from.** `hippo remember`, `hippo_remember` and `POST /v1/memories` refuse a tag that starts with `source:`, and a reference that starts with `slack://` or `github://`, with a 400 and one sentence.
- **`hippo_status` counts what its caller can read.** Private notes and conflicts of other people no longer change the numbers.
- **The graph caps the rows that its reader can see.** A hidden row no longer takes a place under the limit, and `truncated` is true only when readable rows were left out.
- **A key revoked while a request body is on the way ends that request.** Hippo looks at the key again when the body is in.
- **A key made through a sign-in always has an end date.** An admin who signed in and asks for `noExpiry` gets a 400 and one sentence. `hippo auth create --no-expiry` on the host works as before.
- **Hippo starts git with `core.fsmonitor=false`.** A file monitor in a folder's git config no longer runs when hippo reads the state of the folder.
- **Error replies, log lines and `dlq list` print on one line.** Control characters are left out, and a text over 4,096 characters is cut.

### Added

- **`hippo remember` says when a folder has two project names.** If the id in `.hippo-project.json` is not the repository name of the `origin` remote, one line on stderr names both, once for each folder.
