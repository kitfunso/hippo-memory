### Fixed

- **An id from a search still leads an agent to the note after a sleep.** For a copy that a sleep removed, `hippo_forget` and `hippo_supersede` name the one that stays and do nothing, and `hippo_inspect` opens it. For a note that a sleep set aside, the answer gives the command that brings it back. No answer tells of a note that the caller cannot reach.
- **A look around a clean-up no longer keeps faded notes alive.** For 10 minutes after `hippo_sleep`, `hippo_recall` and `hippo_context` count no use in that chat, and a real sleep that takes other notes than the dry run just before it says so in one line. Over HTTP both need an `X-Hippo-Window`. All other searches count as before.

No ledger row: the `fix:` commits under `src/` mend these tools before their first release.
