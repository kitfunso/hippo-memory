### Security

- **`.hippo/.gitignore` now leaves out the database, its backups, the task buffer and the graph files.** An existing store gets the lines the next time it is opened, and your own lines in that file stay. Commit the markdown files to share memory. An ignore line does not untrack a file that git already has: run `git rm --cached .hippo/hippo.db` (and `git rm -r --cached .hippo/backups` if you committed backups). Git history still holds the earlier copies.
