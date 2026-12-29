### Fixed

- Slack messages imported by 3.20 or older are now private. Import a public channel again to open it. No message is deleted.
- `hippo doctor` names each Slack channel that the update closed, and the command that asks Slack for its type. Run it in the home folder too.
- Notes, facts and summaries made from a closed channel are private too. The next `hippo sleep` joins its messages again.
- A fact or summary that a model made from a Slack message, and that sleep copied to the home store, stays readable. To remove it: `hippo forget <id>`.
- The update empties the stored texts of finished chat summaries, which could still hold words of a removed note.
