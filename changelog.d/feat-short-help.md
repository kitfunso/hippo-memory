### Changed

- **`hippo --help` lists the 12 commands people use most.** The full listing of every command and its options, with the examples, is now `hippo help --all`. The short help is 20 lines, where the full listing is 690, so an agent that reads the help spends about 250 tokens instead of about 11,600. `hippo <command> --help` is unchanged.
