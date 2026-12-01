### Changed

- **`packAndExtract` refuses only the dependency fields that `npm install` would fetch.** A peer dependency that `peerDependenciesMeta` marks optional no longer fails the surface snapshot test, because `npm install` skips it too. The `pack-install` test file, which holds the Japanese temp-path check, now runs in the Windows PR lane (`scripts/ci/windows-owners.json`).
