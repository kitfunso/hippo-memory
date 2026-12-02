### Internal

- **Seven more fixed bugs are proved property tests.** D-0033, D-0042, D-0046, D-0052, D-0061, D-0063 and D-0070 each have a forAll test in the file that owns the contract and a plant that puts the old bug back; the replay shows each test passes clean, fails with its plant and passes again. D-0070's test queues more than 32,766 copies of a few memories, the point where the old code asked SQLite for too many variables. The conflict half of D-0033 is its own row, DI-0005, still to prove. The ledger now has 33 proved rows.
