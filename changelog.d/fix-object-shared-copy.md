### Fixed

- **A new version of a policy, process, skill, project brief or customer note removes the shared copy of the old one.** A close and `hippo brief refresh` do it too. Other projects still read the old text as current. The command names each copy that went, and a copy that you promoted stays. After a new version it also prints the `hippo share` command for that version, as other projects then read none. Over HTTP the reply holds the same facts in `alsoRemoved` and `keptCopies`. A member key cannot remove a copy that records no writer; the reply then says so in `sharedCopyError`.
