import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fromWire, toWire, type MemoryWire } from '../../../base/memory/memory-wire.js';
import type { DormantReason } from '../../../base/ports/store/consolidation.js';
import {
  UNPROVEN_REMOVAL,
  isRemovalFile,
  type CopyBackup,
  type RemovalAsk,
  type RemovedProject,
  type SavedNote,
} from '../../../base/ports/store/project-removal.js';
import { errorCode, errorMessage } from '../../../base/util/log.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { writeFileAtomic } from '../../../host/atomic-write.js';
import { ignoreMachineFiles } from '../../../host/key-gitignore.js';
import { readJsonFile } from '../../../host/json-file.js';
import { PRIVATE_DIR } from '../../../host/private-dir.js';
import { realpathOfNearest } from '../../../host/real-path.js';
import type { StoreFiles } from '../runtime/open.js';
import { readEntriesByIds } from '../entries/entry-reads.js';

export const partHash = (rows: readonly SavedNote[]): string =>
  createHash('sha256').update(JSON.stringify(rows)).digest('hex');

function savedRows(db: DatabaseSyncLike, tenant: string, ids: readonly string[]): SavedNote[] {
  const live = readEntriesByIds(db, ids, tenant);
  const stamps = db.prepare(
    'SELECT updated_at, duplicate_hash FROM memories WHERE tenant_id=? AND id=?',
  );
  const faded = db.prepare(
    'SELECT entry_json, reason, strength, dormant_at FROM dormant_memories WHERE tenant_id=? AND id=?',
  );
  return ids.map((id) => {
    const row = live.get(id);
    if (row) {
      const stamp = stamps.get(tenant, id) as { updated_at: string; duplicate_hash: number | null };
      return { ...toWire(row), ...stamp };
    }
    // Keep omitted wire fields omitted so the dormant snapshot round-trips byte for byte.
    const snap = faded.get(tenant, id) as {
      entry_json: string;
      reason: DormantReason;
      strength: number;
      dormant_at: string;
    };
    // SAFETY: the removal selected only snapshots that passed the dormant reader.
    const wire = JSON.parse(snap.entry_json) as MemoryWire;
    return {
      ...toWire(fromWire({ ...wire, tenant_id: tenant })),
      faded: true,
      reason: snap.reason,
      dormant_at: snap.dormant_at,
      dormant_strength: snap.strength,
    };
  });
}

/** The project store will know whether this run reached its second commit. */
export function lastCopies(
  db: DatabaseSyncLike,
  tenant: string,
  project: string,
  store: string,
): CopyBackup | undefined {
  // SAFETY: project_remove records the run and digest together for each batch of copies.
  return db
    .prepare(`SELECT json_extract(metadata_json, '$.run') AS run,
     json_extract(metadata_json, '$.sha256') AS sha256
   FROM audit_log WHERE tenant_id=? AND op='project_remove' AND json_extract(metadata_json,'$.project')=?
   AND json_extract(metadata_json,'$.copiesOf')=? ORDER BY id DESC LIMIT 1`)
    .get(tenant, project, store) as CopyBackup | undefined;
}

function fileName(project: string, run: string): string {
  const safe = project.replace(/[<>:"/\\|?*$`\p{Cc}]/gu, '-');
  return `${safe}-${run.replaceAll(':', '-')}.json`;
}

function reserve(folder: string, project: string, start: Date): string {
  for (let time = start.getTime(); ; time++) {
    const run = new Date(time).toISOString();
    try {
      // Two stores can start in the same millisecond and share the home folder.
      fs.closeSync(fs.openSync(path.join(folder, fileName(project, run)), 'wx', 0o600));
      return run;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  }
}

function pending(
  db: DatabaseSyncLike,
  folder: string,
  tenant: string,
  ask: RemovalAsk,
  { store, ids }: { readonly store: string; readonly ids: readonly string[] },
) {
  const ref = ask.copyBackup;
  if (!ref) return;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ref.run)) throw new Error(UNPROVEN_REMOVAL);
  const completed = db.prepare(`SELECT 1 FROM audit_log WHERE tenant_id=? AND op='project_remove'
   AND json_extract(metadata_json,'$.run')=? AND json_extract(metadata_json,'$.project')=?`);
  if (completed.get(tenant, ref.run, ask.project)) return;
  const file = path.join(folder, fileName(ask.project, ref.run));
  if (!fs.existsSync(file)) return;
  const saved = readJsonFile(file);
  if (
    !isRemovalFile(saved) ||
    saved.run !== ref.run ||
    saved.tenant !== tenant ||
    saved.project !== ask.project ||
    saved.store !== store ||
    partHash(saved.copies) !== ref.sha256
  ) {
    throw new Error(UNPROVEN_REMOVAL);
  }
  // A pruned log no longer tells that the run ended, but its notes are gone from the store.
  const ended = saved.notes.length > 0 && !saved.notes.some((note) => ids.includes(note.id));
  return ended ? undefined : saved;
}

/** A retry can replace only the file whose copies already committed in the other store. */
export function saveRemoval(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenant: string,
  ask: RemovalAsk,
  ids: readonly string[],
) {
  const { project, copies } = ask;
  const store = copies?.of ?? realpathOfNearest(files.hippoRoot);
  const folder = path.join(files.globalRoot, 'removed');
  const rows = savedRows(db, tenant, ids);
  try {
    fs.mkdirSync(folder, PRIVATE_DIR);
    ignoreMachineFiles(files.globalRoot);
    const prior = pending(db, folder, tenant, ask, { store, ids });
    const run = prior?.run ?? reserve(folder, project, files.clock());
    const backup = fileName(project, run);
    const target = path.join(folder, backup);
    const data: RemovedProject = {
      hippo: 'removed-project',
      version: 1,
      run,
      project,
      savedAt: run,
      store,
      tenant,
      notes: copies ? [] : rows,
      copies: copies ? rows : (prior?.copies ?? []),
    };
    writeFileAtomic(target, JSON.stringify(data), { mode: 0o600, inPlace: false });
    return {
      path: target,
      data,
      audit: { run, backup, sha256: partHash(rows), copies: data.copies.length },
    };
  } catch (error) {
    throw new Error(
      `Could not save the removed notes. Nothing was removed. ${errorMessage(error)}`,
      { cause: error },
    );
  }
}
