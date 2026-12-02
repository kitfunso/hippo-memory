### Internal

- **Six more fixed bugs are property tests.** D-0033, D-0042, D-0046, D-0052, D-0061 and D-0063 each have a forAll test in the file that owns the contract and a plant that puts the old bug back; the replay shows each test passes clean, fails with its plant and passes again. D-0070 is marked not a bug: node:sqlite binds a missing value as NULL, so the old IN list picked the same rows. The ledger now has 32 proved rows.
