### Fixed

- **A connector write whose event is already logged answers `duplicate` when it is held for review too.** A resend of a held write with the same event and memory id answers `duplicate` and stores nothing, as the store port promises.
