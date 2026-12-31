// Gives a folder the shared-store rows that an earlier release filed under its bare folder name, which
// any folder of that name may own: only a row whose session ran in this folder, or that is a copy of
// a note this folder holds, is taken.
import * as path from 'node:path';
import { namesakeNames, sharedId } from '../../../base/scope/project-identity.js';
import type { ProjectIdentity } from '../../../base/scope/project-identity.js';
import { HIPPO_DIR } from '../../../base/util/agent-homes.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { claudeSessionCwds } from '../../../host/claude-transcripts.js';
import { folderBornAt } from '../../../host/folder-marker.js';
import type { Host } from '../../../host/host.js';
import { isInitialized } from '../../../host/project-identity.js';
import { appendAuditEvents } from '../audit/audit.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { stampOriginProjects, writeEntryMirrors } from '../entries/entry-writes.js';
import type { SqliteStoreOptions } from '../runtime/grant.js';
import { handlesOf, openStore } from '../runtime/handles.js';
import { TENANT_IDS } from '../runtime/keyset.js';
import { originInSql } from '../runtime/rule-sql.js';

const ACTOR = 'folder-claim';

/** A row filed under a bare folder name, and the session that saved it. */
interface BareRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly session: string | null;
  readonly source: string;
  readonly created: string;
  readonly content: string;
}

interface Bare {
  readonly names: readonly string[];
  readonly since: string;
}

/** The bare rows saved since the folder was made: an older one is of a folder that had its path before.
 * Each hook asks, so the tenants are named and the origin index serves it. */
function bareRows(db: DatabaseSyncLike, { names, since }: Bare): BareRow[] {
  // SAFETY: rows' shape matches the columns named in the SELECT.
  return cachedStatement(
    db,
    `${TENANT_IDS} SELECT id, tenant_id, source_session_id AS session, source, created, content FROM memories
      WHERE tenant_id IN (SELECT tid FROM t WHERE tid IS NOT NULL) AND ${originInSql(names)} AND created >= ?`,
  ).all(...names, since) as BareRow[];
}

/** The working folders each compaction recorded for its session. */
function compactionCwds(db: DatabaseSyncLike): Map<string, string[]> {
  // SAFETY: rows' shape matches the columns named in the SELECT.
  const rows = cachedStatement(
    db,
    'SELECT session_id AS session, cwd FROM compactions WHERE cwd IS NOT NULL',
  ).all() as { readonly session: string; readonly cwd: string }[];
  const cwds = new Map<string, string[]>();
  for (const { session, cwd } of rows) cwds.set(session, [...(cwds.get(session) ?? []), cwd]);
  return cwds;
}

/** The sessions among `rows` that ran in `project` and nowhere else, by every trace there is. */
function sessionsIn(
  db: DatabaseSyncLike,
  { host, project, folder }: { host: Host; project: ProjectIdentity; folder: string },
  rows: readonly BareRow[],
): ReadonlySet<string> {
  const cwds = compactionCwds(db);
  const told = rows.flatMap((r) => r.session ?? []);
  const search = (root: string, of: readonly BareRow[]): void => {
    for (const [s, found] of claudeSessionCwds(root, new Set(of.flatMap((r) => r.session ?? [])))) {
      cwds.set(s, [...(cwds.get(s) ?? []), ...found]);
    }
  };
  search(project.root, rows);
  // A worktree beside the project is not below its root; an older row is of a folder that had its path.
  if (folder !== project.root) {
    const born = new Date(folderBornAt(folder)).toISOString();
    search(
      folder,
      rows.filter((r) => r.created >= born),
    );
  }
  const own = sharedId(project);
  const here = (cwd: string): boolean => sharedId(host.projectIdentity(cwd)) === own;
  const ran = (session: string): boolean => {
    const folders = [...new Set(cwds.get(session))];
    return folders.length > 0 && folders.every(here);
  };
  return new Set(told.filter(ran));
}

type HeldRow = Pick<BareRow, 'id' | 'tenant_id' | 'created' | 'content'>;

/** The ids of the rows a share made from a note of the store at `store`, which may have faded since. */
function copiesOf(
  store: string,
  opts: SqliteStoreOptions,
  rows: readonly BareRow[],
): ReadonlySet<string> {
  const copies = rows.filter((r) => /^(?:shared|promoted):/.test(r.source));
  if (copies.length === 0 || !isInitialized(store)) return new Set();
  const key = (r: Omit<HeldRow, 'id'>): string =>
    JSON.stringify([r.tenant_id, r.created, r.content]);
  const times = JSON.stringify(copies.map((r) => r.created));
  const held = handlesOf(store, opts).on(
    (db) =>
      // SAFETY: rows' shape matches the columns named in the SELECT.
      cachedStatement(
        db,
        `WITH held AS (
           SELECT id, tenant_id, created, content FROM memories
           UNION ALL
           SELECT id, tenant_id, json_extract(entry_json, '$.created'), content FROM dormant_memories
         ) SELECT * FROM held WHERE created IN (SELECT value FROM json_each(?))`,
      ).all(times) as HeldRow[],
    openStore,
  );
  // `hippo sync` keeps the id of the copy it pulls, so a row of that id is no note of this folder.
  const pulled = new Set(copies.map((r) => r.id));
  const notes = new Set(held.filter((r) => !pulled.has(r.id)).map(key));
  const isOwn = (r: BareRow): boolean => r.source === `promoted:${store}` || notes.has(key(r));
  return new Set(copies.filter(isOwn).map((r) => r.id));
}

interface Claim extends Bare {
  readonly ids: ReadonlySet<string>;
  readonly own: string;
}

/** Files the rows `ids` under `own`, with an audit row for each tenant; returns the
 * ids by tenant. */
function take(db: DatabaseSyncLike, { ids: wanted, own, ...bare }: Claim): Map<string, string[]> {
  const taken = new Map<string, string[]>();
  // Read again under the lock: another process of this folder may have taken them.
  for (const { id, tenant_id: tenant } of bareRows(db, bare)) {
    if (wanted.has(id)) taken.set(tenant, [...(taken.get(tenant) ?? []), id]);
  }
  for (const [tenantId, ids] of taken) {
    const rows = ids.map((id) => ({ id, origin: own }));
    stampOriginProjects(db, tenantId, rows);
    const metadata = { into: own, claimed: ids };
    appendAuditEvents(db, [{ tenantId, actor: ACTOR, op: 'project_repair', metadata }]);
  }
  return taken;
}

function claim(
  db: DatabaseSyncLike,
  { hippoRoot, host }: { readonly hippoRoot: string; readonly host: Host },
  { folder, opts }: { readonly folder: string; readonly opts: SqliteStoreOptions },
): void {
  const project = host.projectIdentity(folder);
  const own = sharedId(project);
  const names = namesakeNames(project);
  if (own === '' || names.length === 0 || host.isSharedStore(hippoRoot)) return;
  const bare = { names, since: new Date(folderBornAt(project.root)).toISOString() };
  const held = bareRows(db, bare);
  if (held.length === 0) return;
  const sessions = sessionsIn(db, { host, project, folder }, held);
  const copies = copiesOf(path.join(project.root, HIPPO_DIR), opts, held);
  const mine = held.filter(({ id, session }) => copies.has(id) || sessions.has(session ?? ''));
  if (mine.length === 0) return;
  const ids = new Set(mine.map((r) => r.id));
  const taken = withWriteScope(db, 'claim_folder_rows', () => take(db, { ...bare, ids, own }));
  for (const [tenantId, ids] of taken) {
    for (const entry of readEntriesByIds(db, ids, tenantId).values()) {
      writeEntryMirrors(hippoRoot, entry);
    }
  }
}

/** Takes `folder`'s traced rows in the shared store at `hippoRoot`. A failure is logged and the next
 * command tries again, since a read must not fail for it. */
export function claimFolderRows(hippoRoot: string, folder: string, opts: SqliteStoreOptions): void {
  try {
    const { on } = handlesOf(hippoRoot, opts);
    on((db, files) => claim(db, files, { folder, opts }), openStore);
  } catch (err) {
    log.debug(`old notes of ${folder} not claimed: ${errorMessage(err)}`, errorFields(err));
  }
}
