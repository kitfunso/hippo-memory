### Added

- **`hippo forget --person "<name>"` deletes the notes about a person in one command.** It looks in each project and in the home store, shows what goes, and asks you to type the name. A note that names the person goes, with the facts, summaries and shared copies made from it. A decision, a task or another record stays and loses only the name. Add an e-mail address, a second spelling or a user id (`user:<id>`) with `--also`, and keep a note with `--keep <id>`. An agent can look, but only a person can delete. If more about the person comes in after the list, the delete stops and changes nothing in that store.
  A chat that is still open brings nothing back: no text that it said before the delete and that names the person is saved again, also not in its handoff.
  If the last reply of such a chat names the person, hippo saves no note of that reply.
- **`hippo forget --undo` brings the last of these deletes back, for 7 days.** It asks for the name again.
  It writes over nothing that changed since, and the reply names what did not come back.
  A note that the delete shortened stays beside its old form if you changed it, for example with a pin, a tag or a bad mark.
  If someone forgot or rejected one of its texts after the delete, a note stays out of the undo with every record that belongs to it.

### Fixed

- After you delete a correction, you can state the old rule again and hippo saves it.

### Documentation

- **The README says what a company with its own GitHub server must set.** Set `GITHUB_ENTERPRISE_URL` to the root URL of the server. Without it, `hippo github backfill` asks github.com, and a webhook from your server is stored with no host in its references.

### Known limitations

- After you delete a correction, an older chat that you resume and end can bring back the rule it had ended.
- `hippo forget --person` works on a file store. A server with another store refuses it.
- It names, and does not clean: Git history of a shared `.hippo` folder, exports, support bundles, backups that you made, shell history, the log of who did what, and the session files and own notes of your agents.
- Folder names and project names keep the name, because a change breaks the link to the project.
- It does not guess a nickname, a wrong spelling, a Slack id or a GitHub name. Add each one with `--also`.
- Words about the person that somebody says or saves after the delete are a new note.
- A sleep or `hippo share` between the delete and the undo can leave an extra copy with `[removed]` in the global store.
- In a project where hippo held nothing about the person, a chat that is still open can save the name.
- If an open chat gives its messages no time, words about the person count as said before the delete.
- `hippo capture --file` and `--stdin` have no time either, so they save no text with the name. `hippo remember` saves it.
- If hippo finishes a chat summary more than 10 minutes late, it leaves out each line with the name, also when the chat began after the delete.
- If the name is also a common word, such as Will, an open chat saves no text from before the delete that has this word in it.
  A name of two common words, such as Will Price, holds back "the price will rise" in the same way.
- If the last reply of an open chat ends on the first name and begins with the surname, hippo saves no note of that reply.
- If the words of the name stand in two paragraphs of a handoff that an open chat saves, that handoff is empty.
- If a chat changes a listed note while the command waits for the name, the changed note goes too, and an undo brings it back.
  A backup that `hippo projects repair` makes in that moment also goes, and an undo does not bring it back.
- An undo does not see a good mark that you gave to a shortened note after the delete, so that mark goes with the note.
- An undo brings a note back though one of its tags was rejected after the delete. A reject also leaves such a note.
- An undo also makes a deleted key work again. It does not bring back an old copy of the store, an old log, or the name in your rule page.
- If the note of a decision was gone before the delete and you reject the decision's text after it,
  an undo can bring the name back in the graph.
- If a sleep joins notes between the delete and the undo, one text can stand in two notes.
- If a sleep reads the graph between the delete and the undo, the graph names have the name again after the next sleep.
- A graph name or a record whose note is gone is changed too, also when that note was a personal one.

No ledger row: each `fix:` commit under `src/` mends this command before its first release, or renames one local helper that a check read as a sort.
