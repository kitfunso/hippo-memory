### Fixed

- **`hippo import --vault` with an empty folder no longer archives the whole vault.** A drive that was not mounted, or a wrong path, looked like a vault with every note deleted. The import now stops, changes nothing and says how to remove the notes on purpose.
