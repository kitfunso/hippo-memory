### Added

- **A host can ask who can read a channel or a repository.** `hippo-memory/server` now exports `slackAccessReader`, `githubRepoAccessFromEnv` and `connectorTenant`. A read gives the whole list or rejects. `hippo serve` does not call them.
