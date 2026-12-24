### Fixed

- **A saved chat message no longer gets a markdown file.** `hippo sleep`, `hippo outcome` and other rewrites could write the full text of a message you typed to `.hippo/episodic/`, though the README says it has no mirror. The next sleep removes the files that are already there. If you committed such a file, `git rm --cached` does not clear the git history.
