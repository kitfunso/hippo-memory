### Documentation

- **The notes of 3.37.0 left out some limits.** They are:
  - **Text forgotten with 3.37.0 or an older version.** Text of a memory that you forgot can still be in a merged memory, a fact or a shared copy. With 3.37.0 this is true for a shared copy that had faded, and for a fact of an equal memory that `hippo dedup` or `hippo sleep` had removed. Find it with `hippo recall`, `hippo dormant list` and `hippo dormant list --global`. To remove it, run `hippo reject --value "<the text>" --reason "<why>"` in the project, and once more with `--global` for the global store. Give the whole text: a part of it removes nothing.
  - **An old `hippo serve`.** Restart `hippo serve` and your AI tool after the update: an old server still forgets the old way.
  - **Rows that a shared store or a session in your home folder saved before.** Find them with `hippo recall` and remove one with `hippo forget <id>`; for a message that you typed, add `--archive --reason "<why>"`. A session end also wrote a handoff from your transcript; a shared store now writes none.
  - **Passwords.** After `password:` or `DB_PASSWORD=`, a password is masked when it has a digit, a capital letter and at least 8 characters, or a digit and 12 or more letters, digits, `-`, `_`, `+` or `/`. After "password is" it needs a digit, a capital letter and 10 characters. One in backticks is not masked.
  - **A Windows `.txt` file that an older version imported.** If you import such a file again, the single lines saved before stay; remove them with `hippo forget <id>`.
  - **A cut reply of your own model.** Sleep's facts, topic summaries and follow-up rules also skip a cut reply, as `hippo refine` does.
  - **Handoffs.** A handoff created from inside Claude Code, or with `HIPPO_SESSION_ID` set, belongs to the current session. From another terminal or agent, name the session with `--session <id>`.
  - **`--server`.** An address that answers a request with a web page and no error status is named as not a hippo server.
  - **Personal notes.** A plural that only adds an "s" to a word of four letters or more no longer hides that word from the check of an automatic note.
  - **The graph.** `truncated` no longer counts hidden rows. It can also be true when the readable rows exactly fill the limit.
  - **The dashboard.** It no longer shows personal notes, yours included. It has no sign-in, so it cannot tell whose they are.
  - **Codex.** The session end saves nothing when no session belongs to that folder: `--cd` started Codex elsewhere, or `codex resume` opened a session that began in another folder.
  - **Wrong words.** `hippo hook` and `hippo card list --status` name the valid words after a wrong one, and `hippo help` lists `hippo doctor`. `hippo import`, `decide`, `incident` and `predict` no longer drop extra words in silence.
- **The README counts three commands that can call a model.** `hippo refine` sends each merged memory that it rewrites. It also says which call removes a saved chat message or a vault note over REST, and that the block for Cursor in `AGENTS.md` can stay after `hippo hook uninstall cursor`.
- **`hippo share` and the MCP tool `hippo_share` say that the copy also goes when you supersede or invalidate the memory.**
