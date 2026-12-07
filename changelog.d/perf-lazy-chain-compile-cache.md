### Performance

- **A store already at the current schema now opens without loading the 68 migration modules.** Every command and the command-mode prompt hook used to load the whole migration chain on each start, though a current store runs none of it. The prompt hook now loads 431 modules per turn, down from 498. An older store still loads the chain on its first open and migrates to the same schema as before. Every command prints what it printed before.
