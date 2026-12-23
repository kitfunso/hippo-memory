### Added

- **An admin can approve imported lessons first.** `hippo github backfill --lessons --review` holds each new revert and CODEOWNERS lesson in the review queue with the kind `lesson`. Only an admin decides that kind. A live push is stored at once, as before.
- **Each GitHub import says what waits.** The JSON has a new `counts` field (`added`, `known`, `waiting`), and stderr says how many texts wait for review. A program that runs the command through `runConnectorCommand` can pass `report` and get the counts.
- **`hippo quarantine approve` and `reject` take several ids.** An id that fails does not stop the others, and the command then exits 1.

### Fixed

- **`hippo quarantine list` drops control characters before it frames a held text.** A control character could end the quoted frame early.
- **For store authors:** `runStoreConformance` now requires `tags` on each `briefReceipts` receipt. Without them a project brief loses its untrusted mark.
