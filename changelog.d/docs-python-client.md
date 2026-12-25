### Changed

- **Python SDK: `supersede(id, content)` takes the new text, and `archive(id, reason="...")` needs a reason.** The old calls never worked. The server answered `supersede(id, new_id="...")` with 400 "content is required" and `archive(id)` with 400 "reason is required". Both now raise a `TypeError` before the SDK sends anything.

### Fixed

- **Python SDK: `archive` and `auth_revoke` no longer raise after the server did the work.** The SDK could not read the answer.
- **Python SDK: a list no longer stops at 100 rows.** The eight `list_` methods read every page, unless you name a `limit`. `audit()` gives the newest 100 rows, unless you name a limit.
- **Python SDK: fields that were always empty are filled.** An audit event has its `created_at`, and a drill has its `parent`. `health()` works with a server on another machine, which tells only `ok`.
