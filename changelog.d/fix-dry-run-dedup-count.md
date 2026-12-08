### Fixed

- **`hippo sleep --dry-run` no longer counts a faded memory twice.** When a memory that decay would delete had the same text as a live memory, the dry run counted it as decayed and again as a duplicate, so it previewed one more delete than the real sleep makes. Dedup now skips the rows decay would remove, as the audit already did.
