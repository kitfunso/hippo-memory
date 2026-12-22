### Changed

- **A non-admin now gets 403 from `quarantineList`.** Only an admin reads the review queue.
- **A row in the review queue no longer fades or merges.** Sleep leaves a waiting or rejected row for a person.
- `hippo quarantine` prints the whole held text.
- A held personal note stays its owner's: no grant opens its review scope, and another person's `reject` leaves it.
