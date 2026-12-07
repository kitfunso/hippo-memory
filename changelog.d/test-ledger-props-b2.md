### Internal

- **Ten more fixed bugs are proved property tests.** D-0080, D-0085, D-0086, D-0090, D-0094, D-0097, D-0110, D-0123, D-0126 and D-0136 each have a forAll test in the file that owns the contract and a plant that puts the old bug back; the replay shows each test passes clean, fails with its plant and passes again. Each test compares one outcome per run, so every failing input prints the same pinned text. The ledger now has 43 proved rows.
