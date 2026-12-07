### Internal

- **CI now fails on a store write in `src` that can drop history and has no event or reason.** `docs/store-updates.json` holds the reviewed list for all 113 writes in 44 files: 16 name the event table that keeps the change (13 `audit_log`, 3 `raw_archive`), and 97 give a one-sentence reason. The checks job runs `node scripts/checks/check-update-reasons.mjs`, so a new UPDATE, DELETE, INSERT OR REPLACE or ON CONFLICT DO UPDATE needs its own entry. An event entry holds when the writer INSERTs into the table itself, or through the functions it calls and the SQL consts they read, which the check follows across files with the type checker, so a call to `appendAuditEvents()` counts. 24 reasons still name an audit row, because a caller of the writer writes that row and the check follows calls only downward. 7 reasons start with "Follow-up:", because those writes drop history that an audit could need. They are roadmap material:
  - `upsertSlackWorkspace()`: moving a Slack workspace to another tenant writes no audit row.
  - `removeSlackWorkspace()`: removing a Slack workspace route writes no audit row.
  - `replaceDormantEntry()`: the agent note sync's prefix move rewrites a dormant snapshot's source and project with no audit row.
  - `deleteExpiredDormantRow()`: sleep deletes dormant memories past the retention cutoff for good and keeps only a count, not the ids.
  - `moveDormantAndDelete()`: sleep's batch deletes decayed, retired and dormant-moved rows with no audit row per id.
  - `renameEntrySource()`: the agent note sync's adopt step replaces a legacy row's source with no audit row.
  - `renameEntrySourceAndOrigin()`: the agent note sync moves a row's source and project to a new prefix with no audit row.
