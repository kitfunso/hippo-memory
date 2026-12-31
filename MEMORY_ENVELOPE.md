# Memory envelope

Every row in `memories` carries the canonical envelope as of schema v14 (A3) + v15 (hardening).

## Fields

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `kind` | TEXT | yes | `raw \| distilled \| superseded \| archived`. Default `distilled`. Append-only when `kind='raw'`. |
| `scope` | TEXT | no | NULL = global / un-scoped. Format conventions: `team:<id>`, `project:<id>`, `customer:<id>`. A5 will tighten tenant semantics. |
| `owner` | TEXT | no | `user:<id>` or `agent:<id>`. |
| `artifact_ref` | TEXT | no | URI to the source artifact. Examples: `slack://team/channel/<ts>`, `gh://owner/repo/pr/<n>`, `file:///abs/path`. |
| `session_id` | TEXT | no | Aliased to existing `source_session_id` column. Same field, named in the envelope for clarity. |
| `confidence` | TEXT | yes | `verified \| observed \| inferred \| stale`. Existing field, repurposed as part of the envelope. |
| `created` | TEXT | yes | Existing timestamp; satisfies envelope `timestamp`. |

## Invariants

1. **Append-only on raw.** `DELETE FROM memories WHERE kind='raw'` aborts via `trg_memories_raw_append_only`. The only legitimate path to remove a `kind='raw'` row is `archiveRawMemory(db, id, { reason, who })` from `src/store/sqlite/entries/raw-archive.ts`, which snapshots into `raw_archive`, flips `kind` to `'archived'`, then deletes in one SAVEPOINT (also purges the `memories_fts` row so archived content is not searchable post-archive).
2. **Kind enforcement.** INSERT/UPDATE with `kind=NULL` or `kind` outside `{raw, distilled, superseded, archived}` aborts via `trg_memories_kind_check_insert` / `_update` (v15). ALTER TABLE cannot add CHECK on existing-data columns in SQLite, so triggers fill the gap.
3. **Provenance discipline.** New tables introduced after v14 must include `kind` and (post-A5) `tenant_id`.

## CLI surface (v15)

- `--kind` accepts `distilled` (default) or `superseded` only. `raw` is reserved for ingestion connectors (E1.x: Slack/Jira/Gmail) and for the messages session capture saves whole (`src/surface/capture/user-messages.ts`); their removal goes through `archiveRawMemory` (`hippo forget <id> --archive --reason <why>`). `hippo forget` and conflict resolution abort on `kind='raw'` via the append-only trigger, and sleep never deletes one (the decay pass keeps a faded raw row in place, and the quality audit skips raw rows), so exposing `--kind raw` would create unforgettable memories. `archived` is an internal sentinel set only inside `archiveRawMemory`'s SAVEPOINT.
- `--scope <value>` writes the envelope `scope` column AND adds a `scope:<value>` tag (additive dual-write). `hippo recall --scope` reads the `scope` column and adds that scope to the rows you can already see. The tag changes the rank only.
- `--owner <value>` and `--artifact-ref <uri>` are passed through unchanged; format is advisory (`user:<id>` / `agent:<id>` for owner; URI scheme for artifact_ref).
- On a shared store only a connector or an importer sets an `--artifact-ref` that starts with `slack://` or `github://`, or a tag that starts with `source:`. A local store takes both.

## Footguns to avoid

- **Do not use `INSERT OR REPLACE` on `memories`.** SQLite fires the `BEFORE DELETE` trigger during conflict resolution; on a `kind='raw'` row this aborts the upsert. Use `upsertEntryRow` (ON CONFLICT DO UPDATE) in `src/store/sqlite/entries/entry-row.ts` or `archiveRawMemory` for raw rows.
- **Do not directly `DELETE FROM memories` for `kind='raw'`.** Always go through `archiveRawMemory(db, id, { reason, who })` so the audit trail in `raw_archive` is preserved. A cleanup pass that deletes rows (decay, dedup, the quality audit) must skip raw rows: one refused DELETE rolls back the whole batch, and the same row refuses it again on every later run.
- **Ingestion code must declare `kind` explicitly** when writing genuinely raw transcripts. The default in `createMemory()` is `'distilled'`; `importers.ts` (ChatGPT/Claude/Cursor pastes) and the lessons `capture.ts` extracts keep this default because their content is processed, not raw transcript. The messages session capture saves whole are raw transcript, so `capture.ts` writes them with `kind: 'raw'`, an `owner` and an `artifact_ref`. The Slack and GitHub connectors and the vault import set `kind: 'raw'` explicitly, and a new connector must do the same.

## Surfacing

- `hippo recall --why` prints envelope lines under each result.
- `hippo remember` accepts `--kind`, `--scope`, `--owner`, `--artifact-ref` flags.
- The TypeScript type `MemoryEntry` (in `src/base/memory/entry.ts`) carries the envelope; `createMemory` defaults missing fields to `kind='distilled'` + nulls.

## What this enables

- **A4 right-to-be-forgotten.** `archiveRawMemory` is the primitive; A4 will wrap it in a `hippo forget --user X --everywhere` workflow. That workflow must also cover `dormant_memories` (schema v44, below), which keeps full content.
- **A5 multi-tenancy.** `scope` + `owner` are the foundation. Each row also has a `tenant_id`, and every store port method takes a tenant.
- **E1 ingestion connectors.** Every Slack/Jira/GitHub message lands as `kind='raw'` with full provenance; `hippo sleep` promotes selected receipts to `kind='distilled'`.
- **E3 graph layer.** Graph indexer reads only `kind IN ('distilled','superseded')` rows; `kind='raw'` is structurally inaccessible.

## Forgotten marks (schema v73)

When a person deletes a memory, the delete leaves marks of its words, in the same
transaction. The saves from a chat ask about them, so the end of the chat does not save
the note again.

- **Table.** `forgotten_values (tenant_id, mark, root, words, forgotten_at)`. A mark is
  HMAC-SHA256 with a key per store (`meta` row `forgotten_values_key`) over the tenant, the
  scope, the project and the words. A delete leaves no text and no plain hash of it in the
  table, in `meta` or in the audit log. The marks of a rejected value name its digest in
  `root`, so that an unreject lifts them; `rejected_values` holds the same digest. Who holds
  the whole database file also holds the key.
  Each store writes `wordCount(form)` from `hippo-memory/store-kit` to `words`.
- **What counts.** The words of the whole note, and of each sentence or line of three words
  or more. A text said before the delete that holds them in order stays out, except with
  a "not" word right before them. One or two words must fill the message once opening
  words such as "Remember this:" are removed. Path and option signs count, so `tmp/logs`
  differs from `/tmp/logs` and `force` from `--force`.
- **When it was said.** A message of the person has its own time. A reply of the agent, a chat
  summary and the session digest count as said when their chat began. A chat file with no times
  counts as said before the delete. A chat with no message yet counts from its first message when
  its file has no opening time.
- **Spellings.** Marks and copies cover the original, the local chat save with secrets and
  emails masked, and the shared save with home folders masked as `[home]` too.
- **Timing.** A repeated message takes the time and line reference of its latest dated
  occurrence. Forget and archive skip chat rows created after the operation began.
- **Finished summaries.** When a mark refuses an item, the finished record omits it
  from the list and clears the summary that could repeat it. Other items stay in order.
- **Scope.** Open names such as `backend` share marks and chat copies with unscoped notes.
  A private or restricted note leaves marks and matches copies only in its own scope.
  A held note counts where it came from. A reject still applies across the tenant.
- **Who sets marks.** `hippo forget`, also with `--archive`, `hippo dormant forget`, the
  dashboard and the server's delete, the loser of a conflict that goes, and
  `hippo reject`. The marks of a reject count in every project, and `unreject` lifts them.
  Sleep, a merge, a restore, an import and a connector set none.
- **Who asks.** The automatic saves from a chat, `hippo capture --file` and `--stdin`, the
  items of a chat summary and the session digest. `hippo remember`, an edit, an import and a
  sync never ask. The import of a Claude Code chat start asks: a pulled file counts as said
  before the delete.
- **Failure.** If the marks cannot be written, the memory stays. If they cannot be read, the
  chat save stores nothing.
- **Older binaries.** Schema v73 does not raise `min_compatible_binary`. Hippo 3.45 and older
  do not know the marks, so a deleted note can come back through them. Upgrade
  every binary that shares a store.

## Rejected values (AT1, schema v41)

A human who rejects a fact gets a durable say: `hippo reject` tombstones the
value so it refuses to come back, across every write surface, not just the
one row the human saw.

### Semantics

- **Exact-normalized-value match, not semantic.** `normalizeValueForRejection`
  (`src/base/records/rejection-digest.ts`) does Unicode NFC → lowercase → collapse whitespace runs
  → trim. No punctuation stripping — over-normalization creates false
  refusals, which are worse than misses. `rejectionDigest` is the full
  sha256 hex (64 chars) of the normalized string.
- **Lead-ins.** Rejecting a row with a lead-in by its id blocks the text under
  that lead-in only. `hippo reject --value "<text>" --reason "<why>"` blocks it
  everywhere.
- **Digest-keyed.** The `rejected_values` table stores `(tenant_id, digest)`
  as its primary key — never the raw text. A lookup is one indexed point
  query.
- **Per-store.** Each SQLite store carries its own `rejected_values` table.
  Rejecting a value in the local store refuses local re-writes — including a
  `syncGlobalToLocal` pull that would otherwise re-import it from global —
  but does not reach into other stores. Rejecting in the store where the
  value lives is the v1 contract.
- **Per-tenant.** The primary key includes `tenant_id`; tenant B can write a
  value tenant A rejected.

- **A reject in the review queue writes the same tombstone.** `hippo quarantine
  reject <id>` stores it in the transaction of the decision, under the reason
  "rejected in the review queue", and removes no other row but a copy shared to the
  global store. A later approve of a second held copy is refused. A scope reviewer's reject writes
  none. Three other held texts
  get no tombstone: a merge that sleep made and a promotion, because the notes they
  came from still hold the text, and one person's private note, because a tombstone
  counts for the tenant. A memory deleted before the decision gets none either.
  An edit on Slack or GitHub into a rejected text is refused, and the old text can
  go with it.

### What is (and isn't) stored

- **No raw content and no preview.** Only `reason`, `rejected_by`,
  `rejected_at`, `source_memory_id` (provenance only, no FK — the tombstone
  outlives the row), and `normalized_chars` (a weak sanity aid for humans
  listing tombstones). `reason` is the tombstone's only human-readable
  identity, which is why `hippo reject` requires it.
- **GDPR rationale.** A rejected value may itself be a secret or PII ("never
  store my key again"); persisting it in the tombstone would defeat the
  point. This follows the `raw_archive` redaction precedent (payload is
  `{redacted:true, ...}`). The human sees the content once, at reject time
  (the CLI echoes it); afterwards `reason` is all that remains.

### Write-refusal contract

The guard lives at the single INSERT choke point, `upsertEntryRow`
(`src/store/sqlite/entries/entry-row.ts`). It fires when an incoming write's content digest matches a
tombstone AND the write introduces that content (a new row, or a same-id
UPDATE changing content onto a rejected value). A miss costs one indexed
point query; a hit adds one more to classify new-row vs content-introduction.
On a hit it throws `RejectedValueError` — fail-loud, no silent downgrade.

Two shapes of caller, both pinned by tests:

- **Single-item surfaces fail loud.** `hippo remember` (CLI/api/MCP/HTTP),
  domain-object writers, and `api.supersede`'s successor write propagate the
  refusal to the caller with the tombstone's reason.
- **Multi-item surfaces contain the refusal per item and keep going.**
  `capture`, post-compact items, importers, the agent memory import,
  `syncGlobalToLocal`/`promoteToGlobal`/`shareMemory`'s sync-down path,
  connector ingest, and the DAG summary builders (`buildDag`,
  `buildEntityProfiles`) catch `RejectedValueError` per item, skip it, count
  it, and finish the batch. A refusal is per-VALUE — sibling items must
  survive. `bootstrapLegacyStore` and `importNewFiles` run the same guard per
  row over the markdown mirrors that a store reads in.
- **The batch write checks once per batch.** `batchWriteAndDelete`
  (consolidation merges + auto-promote rollups) checks the tombstones itself.
  It leaves out a write that matches one and lands the rest.
- **Refusal audits survive rollback.** The `reject_refusal` audit row is
  written by the transaction owner (`writeEntry`, `api.supersede`) *after*
  its own rollback completes, via `auditRejectionRefusal` — never inside a
  scope the caller's own rollback would claw back.

### `unreject` allows the text again, and restores nothing

`hippo unreject <digest-prefix>` deletes the tombstone, so the text can be
saved again. It does not bring back a removed memory, its pin or its tags:
`reject` deletes those for good. The owner of a local store runs it; on a team
server an admin allows the text again. There is no per-write
force-override flag. A second path through the guard is a second thing to
get wrong — start minimal, add on demand.

### Multi-binary gap

Schema v41 does **not** bump `min_compatible_binary`. Rejection is enforced
by binaries >= 1.31.0; an older binary sharing a synced store can still
write the rejected value back in, silently — no refusal, no warning. Upgrade
every binary that shares a store. This is a deliberate v1 tradeoff (bumping
would hard-lock every old binary out of the store entirely, disproportionate
for the dominant single-user single-binary deployment), not an oversight.

### Mirror cleanup

Purging a removed row's markdown mirror (`.md` file) is best-effort, not
guaranteed. `cleanupArchivedMirrors` (the reaper, run on every `openHippoDb`)
only scans `raw_archive` — it retries a failed purge for `kind='raw'` ids
only. Non-raw ids have no reaper: if the post-commit unlink (retried once)
still fails, the file stays on disk with no automatic retry, ever. The
failure message names the exact leftover path(s) for a human to delete.

This is not silent data loss, because the tombstone does the actual work: a
stale mirror sitting on disk cannot resurrect the value it names.
Only `bootstrapLegacyStore` (the first open of an empty store) and
`importNewFiles` read mirrors in. `importNewFiles` runs at each `hippo init`
(the files that git tracks) and at the start of a Claude Code chat (the files that
are also the same as on `origin/HEAD`). Both leave out each id that
this store forgot, archived, rejected or made dormant, also after an
`unreject`. But the FILE itself persists until a human deletes it. To take
such a file back in, run `hippo import --markdown <file>`.

### Known limitation

Matching is exact-normalized-value only. A paraphrase of a rejected fact —
different words, same meaning — is not caught. This is out of scope for v1;
semantic/paraphrase-tolerant matching is research, not a documented gap in
the guard's correctness.

## Dormant memories (schema v44)

The sleep decay pass moves a memory that faded below the threshold into
`dormant_memories` instead of deleting it (`src/store/sqlite/dormant/dormant.ts`; on by default,
`{"dormant":{"enabled":false}}` opts out). The snapshot insert and the
`memories` delete run in one transaction, so a memory is never in both tables
or in neither.

- **Content is kept.** Unlike `raw_archive` (metadata only), a dormant row
  holds the full content plus a `MemoryEntry` snapshot, so treat it as stored
  memory for privacy purposes: `hippo dormant forget <id>` deletes one for
  good, and a right-to-be-forgotten sweep must include this table.
- **Out of every read path.** A dormant memory is no longer a `memories` row,
  so recall, context, dedup, merge and conflict detection never see it.
- **Tombstones win.** `hippo reject` deletes dormant copies with the same
  digest, and `hippo dormant restore` goes through the normal write path, so
  the rejection guard refuses a value rejected by an older binary too.
- **Never raw.** A faded `kind='raw'` row stays in `memories` (append-only);
  it is neither deleted nor made dormant.
- **Never secrets.** A faded memory the secret detector flags is deleted, not
  kept dormant.
- **Bounded.** Sleep deletes a dormant row older than `dormant.retentionDays`
  (default 180; 0 keeps them forever), even with the feature switched off.
- **Restores are labels.** Each restore writes a `dormant_restore` audit row
  (reason, strength at dormancy, days dormant): training signal for a learned
  lifecycle.

## Out of scope here (deferred)

- Encryption-at-rest, secret-scrub, PII redaction (A4)
- Right-to-be-forgotten workflow (A4 — `archiveRawMemory` primitive lands here only)
