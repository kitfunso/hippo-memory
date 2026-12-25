### Fixed

- **The Python SDK can replace a memory with a new text.** `supersede()` sent an id where the server wants the text, so each call failed.
- **The Python SDK no longer raises after `archive` and `auth_revoke`.** The memory or the key was already gone when the error came. `archive` now asks for a reason, as the server always did.
- **The Python SDK fills the time of an audit event and the parent of a drill.** Both were always None.
- **A `list_` call of the Python SDK holds every row.** It stopped at the first 100 rows without a word. A call that names a limit still gets one page. `audit()` gives the newest 100 rows, unless you name a limit.
- **`health()` of the Python SDK works with a server on another machine.** Such a server does not tell its version, start time or pid, and the SDK raised an error.
- **The Python SDK text says that a recall row has no tags.** It promised them, and the list was always empty. `get_context` returns full rows.
