### Fixed

- **The list of registered workspaces no longer fills up with folders that are gone.** `hippo daily-runner` now drops each listed folder that no longer exists and prints how many it dropped. A project on a Windows drive or network share that is not connected, or on a removable drive under /Volumes, /media or /run/media that was ejected, stays listed. `npm run smoke:pack` now runs the packed CLI in its own home folder, so it no longer lists its temporary folders in your `~/.hippo/workspaces.json`.
