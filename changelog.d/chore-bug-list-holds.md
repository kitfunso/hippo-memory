### Internal

- **A fixed bug can no longer slip out of the bug list.** CI refuses a pull request whose `fix` commit touches `src/` with no ledger row or `No ledger row:` reason, the fix count reads the grouped CHANGELOG bullets, and the dead-letter list and `hippo dedup dry-run` tests can now fail.
