import { parseMemoryId } from '../../../base/memory/memory-id.js';
import { memoryNotFoundText, RejectedValueError } from '../../../base/errors/api-errors.js';
import { isGeneratedSummary, type MemoryEntry } from '../../../base/memory/entry.js';
import { BUNDLE_HEADER } from '../../../base/memory/memory-quality.js';
import { fromWire } from '../../../base/memory/memory-wire.js';
import {
  UNPROVEN_REMOVAL,
  type PutBack,
  type PutBackAsk,
  type RemovedProject,
  type SavedNote,
} from '../../../base/ports/store/project-removal.js';
import type { ProjectTagScope } from '../../../base/ports/store/project-tags.js';
import { isFactEdit } from '../../../base/records/merge-undo.js';
import { rejectionDigest, rowDigests } from '../../../base/records/rejection-digest.js';
import { assertWriteRight } from '../../../base/scope/recall-scope.js';
import { heldTexts } from '../../../base/util/same-text.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { withWriteScopeOr, type DatabaseSyncLike } from '../../../db/index.js';
import { realpathOfNearest } from '../../../host/real-path.js';
import { appendAuditEvents } from '../audit/audit.js';
import { insertDormantRow } from '../dormant/dormant-rows.js';
import { upsertEntryRow } from '../entries/entry-row.js';
import { markMirrorCleaned } from '../entries/raw-archive.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import {
  checkRejectionGuard,
  deleteRejectedValue,
  readRejectedValue,
} from '../review/rejection.js';
import { oldestFirst } from '../../rules/order.js';
import type { StoreFiles } from '../runtime/open.js';
import { partHash } from './removal-backup.js';

interface Proof {
  readonly id: number;
  readonly ts: string;
}

function prove(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenant: string,
  { file, part, reader }: PutBackAsk,
): Proof {
  const { run, project, store } = file;
  const rows = file[part];
  const copies = part === 'copies';
  if (
    file.hippo !== 'removed-project' ||
    file.version !== 1 ||
    tenant !== file.tenant ||
    file.savedAt !== run ||
    (!copies && store !== realpathOfNearest(files.hippoRoot))
  ) {
    throw new Error(UNPROVEN_REMOVAL);
  }
  // SAFETY: audit_log assigns an integer id and a text timestamp to each removal.
  const proof = db
    .prepare(`SELECT id, ts FROM audit_log WHERE tenant_id=? AND op='project_remove'
   AND json_extract(metadata_json, '$.run')=? AND json_extract(metadata_json, '$.project')=?
   AND json_extract(metadata_json, '$.copiesOf') IS ? AND json_extract(metadata_json, '$.copies')=?
   AND json_extract(metadata_json, '$.sha256')=?`)
    .get(tenant, run, project, copies ? store : null, file.copies.length, partHash(rows)) as
    | Proof
    | undefined;
  if (!proof) throw new Error(UNPROVEN_REMOVAL);
  for (const row of rows) {
    if (row.tenant_id !== tenant) throw new Error(UNPROVEN_REMOVAL);
    assertWriteRight(reader, row, row.id, memoryNotFoundText(row.id));
  }
  return proof;
}

function takenSince(db: DatabaseSyncLike, tenant: string, after: number): Set<string> {
  // The sequence distinguishes two actions with the same clock stamp.
  const ids = db
    .prepare(`WITH later AS (
   SELECT target_id, metadata_json FROM audit_log WHERE tenant_id=? AND id>?
   AND op IN ('forget','archive_raw','reject_value','quarantine_reject','conflict_resolve','forget_person')
 ) SELECT target_id AS id FROM later WHERE target_id IS NOT NULL
 UNION SELECT j.value AS id FROM later,json_each(later.metadata_json, '$.removedIds') AS j`)
    .all(tenant, after) as Array<{ id: string }>;
  return new Set(ids.map((row) => row.id));
}

/** The log tells a person's rejection from the mark that a removal leaves on a learned note. */
function rejectedSince(db: DatabaseSyncLike, tenant: string, after: number): string[] {
  const rows = db
    .prepare(`SELECT digest FROM rejected_values WHERE tenant_id=? AND digest IN (
   SELECT coalesce(json_extract(metadata_json, '$.digest'), json_extract(metadata_json, '$.rejectedDigest'))
   FROM audit_log WHERE tenant_id=? AND id>?
   AND op IN ('reject_value','quarantine_reject','conflict_resolve'))`)
    .all(tenant, tenant, after) as Array<{ digest: string }>;
  return rows.map((row) => row.digest);
}

/** SHORTCUT: a twin of `removeDerivedRows`, which reads a store and not a file; change both together. */
function holdersOf(
  rows: readonly MemoryEntry[],
  holds: (row: MemoryEntry) => boolean,
): MemoryEntry[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const held = new Map(rows.filter(holds).map((row) => [row.id, row]));
  const facts = new Map<string, MemoryEntry>();
  for (let size = -1; size !== held.size + facts.size;) {
    size = held.size + facts.size;
    for (const row of rows) {
      if (held.has(row.extractedFrom ?? '')) facts.set(row.id, row);
      const edit = facts.has(row.id) ? byId.get(row.supersededBy ?? '') : undefined;
      if (edit && isFactEdit(row, edit, facts)) facts.set(edit.id, edit);
      const joined = row.source === 'consolidation' && row.parents.some((id) => held.has(id));
      if (joined || facts.has(row.id)) held.set(row.id, row);
      const above = held.has(row.id) ? byId.get(row.dagParentId ?? '') : undefined;
      if (above && isGeneratedSummary(above)) held.set(above.id, above);
    }
  }
  return [...held.values()].sort((a, b) => b.dagLevel - a.dagLevel || oldestFirst(b, a));
}

/** Both parts of the file: the copy of a fact names its source in the project. */
const savedRows = (file: RemovedProject) => [...file.notes, ...file.copies].map(fromWire);

function digestsIn(row: MemoryEntry): string[] {
  // A shared copy of a joined note has another source, but the same text.
  const bundle = BUNDLE_HEADER.test(row.content) ? { ...row, source: 'consolidation' } : row;
  return [...rowDigests(row), ...heldTexts(bundle).map(rejectionDigest)];
}

function allowed(db: DatabaseSyncLike, row: SavedNote): boolean {
  try {
    checkRejectionGuard(db, {
      tenantId: row.tenant_id,
      entryId: row.id,
      content: row.content,
      leadIn: row.lead_in,
    });
    return true;
  } catch (error) {
    if (error instanceof RejectedValueError) return false;
    throw error;
  }
}

/** `stayOut` lists ids of both parts of the file, so the other store needs no list of its own. */
function selectNotes(
  db: DatabaseSyncLike,
  { file, part, rejected = [], named = [], stayOut = [] }: PutBackAsk,
  tenant: string,
  proof: Proof,
) {
  const rows = savedRows(file);
  const out = new Set(stayOut);
  for (const { id } of holdersOf(rows, (row) => named.includes(row.id))) out.add(id);
  const later = takenSince(db, tenant, proof.id);
  const exists = db.prepare(`SELECT 1 FROM memories WHERE tenant_id=? AND id=?
    UNION ALL SELECT 1 FROM dormant_memories WHERE tenant_id=? AND id=?`);
  const has = (id: string) => exists.get(tenant, id, tenant, id) !== undefined;
  const absent = file[part].filter((row) => !has(row.id));
  // A removal may have marked one of several notes with identical text.
  for (const row of absent) {
    if (later.has(row.id) || out.has(row.id)) continue;
    const digest = rejectionDigest(row.content);
    const mark = readRejectedValue(db, tenant, digest);
    if (mark?.sourceMemoryId === row.id && mark.rejectedAt <= proof.ts) {
      deleteRejectedValue(db, tenant, digest);
    }
  }
  for (const row of absent) if (later.has(row.id) || !allowed(db, row)) out.add(row.id);
  // A shared copy goes by its text: its id and source do not tell which note it copies.
  const gone = rows.filter((row) => out.has(row.id));
  const texts = new Set([...rejected, ...gone.flatMap(rowDigests)]);
  for (const row of rows.filter((one) => one.source.startsWith('shared:'))) {
    if (rowDigests(row).some((digest) => texts.has(digest))) out.add(row.id);
  }
  const keep = absent.filter((row) => !out.has(row.id));
  return {
    keep,
    dead: (id: string) => (later.has(id) || out.has(id)) && !has(id),
    counts: {
      already: file[part].length - absent.length,
      restored: keep.length,
      skipped: absent.length - keep.length,
      stayOut: [...out],
    },
  };
}

/** Reads the links in the file, not in the store, so a second import names the same rows. */
function heldSince(
  db: DatabaseSyncLike,
  { file, part, rejected = [] }: PutBackAsk,
  digestsHere: readonly string[],
  keep: readonly SavedNote[],
): Pick<PutBack, 'holding' | 'rejected'> {
  const digests = [...rejected, ...digestsHere];
  const out = new Set(digests);
  const holds = (row: MemoryEntry) => digestsIn(row).some((digest) => out.has(digest));
  const holders = digests.length ? holdersOf(savedRows(file), holds) : [];
  const own = new Set(file[part].map((row) => row.id));
  const back = new Map(keep.map((row) => [row.id, row.faded === true]));
  const now = db.prepare(`SELECT 0 AS faded FROM memories WHERE tenant_id=? AND id=? AND content=?
    UNION ALL SELECT 1 FROM dormant_memories
    WHERE tenant_id=? AND id=? AND json_extract(entry_json, '$.content')=?`);
  const isFaded = ({ id, tenantId, content }: MemoryEntry): boolean | undefined => {
    const row = now.get(tenantId, id, content, tenantId, id, content) as
      | { faded: number }
      | undefined;
    return back.get(id) ?? (row && row.faded === 1);
  };
  return {
    holding: holders.flatMap((row) => {
      const faded = own.has(row.id) ? isFaded(row) : undefined;
      return faded === undefined ? [] : [{ id: row.id, faded }];
    }),
    rejected: [...digests, ...holders.flatMap(rowDigests)],
  };
}

function withRemainingLinks(row: SavedNote, dead: (id: string) => boolean) {
  const entry = fromWire(row);
  const link = (id: string | null) => (id && dead(id) ? null : id);
  return {
    ...entry,
    supersededBy: link(entry.supersededBy),
    extractedFrom: link(entry.extractedFrom),
    dagParentId: link(entry.dagParentId),
    parents: entry.parents.filter((id) => !dead(id)),
    conflictsWith: entry.conflictsWith.filter((id) => !dead(id)),
  };
}

function restoreRows(
  db: DatabaseSyncLike,
  scope: ProjectTagScope,
  { keep, dead }: ReturnType<typeof selectNotes>,
  ts: string,
) {
  const stamps =
    db.prepare(`UPDATE memories SET updated_at=?,duplicate_hash=?,summary_dirty=?,last_rebuilt_at=?,
    rebuild_count=? WHERE tenant_id=? AND id=?`);
  const live: SavedNote[] = [];
  for (const row of keep) {
    const entry = withRemainingLinks(row, dead);
    if (row.faded) {
      insertDormantRow(db, {
        entry,
        reason: row.reason,
        strength: row.dormant_strength,
        dormantAt: row.dormant_at,
      });
      continue;
    }
    upsertEntryRow(db, entry);
    stamps.run(
      row.updated_at,
      row.duplicate_hash,
      Number(entry.summaryDirty),
      entry.lastRebuiltAt,
      entry.rebuildCount,
      scope.tenantId,
      row.id,
    );
    // The archive reaper must not remove the restored mirror on the next open.
    if (entry.kind === 'raw') markMirrorCleaned(db, parseMemoryId(entry.id), ts);
    live.push(row);
  }
  markMirrorsDue(
    db,
    live.map((row) => row.id),
  );
  appendAuditEvents(
    db,
    live.map(({ id: targetId, kind, scope: visibility }) => ({
      ...scope,
      op: 'remember',
      targetId,
      metadata: { kind, scope: visibility },
    })),
  );
}

/** Prove and restore one part under one write lock, including the removal's own rejection marks. */
export function putBackNotes(
  db: DatabaseSyncLike,
  files: StoreFiles,
  scope: ProjectTagScope,
  ask: PutBackAsk,
): PutBack {
  const done = withWriteScopeOr<PutBack, PutBack>(db, 'put_back_notes', (rollback) => {
    const proof = prove(db, files, scope.tenantId, ask);
    const selected = selectNotes(db, ask, scope.tenantId, proof);
    const rejected = rejectedSince(db, scope.tenantId, proof.id);
    const answer = { ...selected.counts, ...heldSince(db, ask, rejected, selected.keep) };
    if (ask.dryRun) return rollback(answer);
    restoreRows(db, scope, selected, proof.ts);
    return answer;
  });
  if (!ask.dryRun && done.restored) deferDueMirrors(files);
  return done;
}
