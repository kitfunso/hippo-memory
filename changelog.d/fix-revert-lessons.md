### Fixed

- **A revert commit is no longer learned as the change it took back.** The memory now starts with "Reverted:". Commits that start with "Revert" or "Hotfix" are learned too, where before they gave nothing.
