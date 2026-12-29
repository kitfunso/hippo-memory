### Fixed

- **`hippo doctor` lists the other project names when there are three or more.** It said nothing, so notes that agents do not see went unnoticed. It now gives each name with its count, and no merge command.
- **A commit of one project no longer makes notes of another project weaker.** `hippo learn` in the global store or a shared store now weakens only notes of the repo's project and notes of no project.
- **`hippo forget` clears every copy of a note while an older `hippo serve` runs.** The older server removed the note but could leave words of it in the store. The command now does the removal itself.
