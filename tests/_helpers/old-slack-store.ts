// Slack rows as hippo 3.20.0 stored them, and the store put back to the schema before the step that closes them.
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { getMeta } from '../../src/db/meta.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { insertDormantRow } from '../../src/store/sqlite/dormant/dormant-rows.js';
import { createMemory } from './default-half-life-memory.js';
import { markSlackEventSeen, writeEntry } from './root-forms.js';

/** Where a row sits: on the memories table, held for review there, or faded into the dormant table. */
type Place = 'live' | 'held' | 'faded';

const publicScope = (channel: string): string => `slack:public:${channel}`;
export const slackTs = (n: number): string => `17000${String(n).padStart(5, '0')}.000100`;
export const slackTime = (n: number): string => new Date(Number(slackTs(n)) * 1000).toISOString();

export function withDb<T>(root: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

export function put(root: string, entry: MemoryEntry, place: Place = 'live'): MemoryEntry {
  if (place === 'faded') {
    const move = { entry, reason: 'decay', strength: 0.01, dormantAt: '2026-06-01T00:00:00.000Z' } as const;
    withDb(root, (db) => insertDormantRow(db, move));
    return entry;
  }
  if (place === 'live') {
    writeEntry(root, entry);
    return entry;
  }
  const held = { ...entry, scope: quarantineScopeFor(entry.scope) };
  writeEntry(root, held);
  withDb(root, (db) =>
    db
      .prepare(
        `INSERT INTO memory_quarantine (tenant_id, memory_id, original_scope, reason, status, quarantined_at)
         VALUES (?, ?, ?, 'instruction_like', 'pending', '2026-06-01T00:00:00.000Z')`,
      )
      .run(held.tenantId, held.id, entry.scope),
  );
  return held;
}

interface OldMessage {
  readonly tenantId?: string;
  /** The key the event log names the row by; null for a home store, which has no log. */
  readonly eventId?: string | null;
  readonly place?: Place;
  readonly over?: Partial<MemoryEntry>;
}

const backfillKey = (channel: string, n: number): string => `backfill:T1:${channel}:${slackTs(n)}`;

/** One imported message: under the public scope whatever the channel is, dated by the import. */
export function oldMessage(root: string, channel: string, n: number, m: OldMessage = {}): MemoryEntry {
  const made = createMemory(`${channel} says the payroll figure number ${n}`, {
    kind: 'raw',
    layer: Layer.Episodic,
    scope: publicScope(channel),
    tags: ['source:slack', `channel:${channel}`, 'user:U1'],
    owner: 'user:U1',
    artifactRef: `slack://T1/${channel}/${slackTs(n)}`,
    tenantId: m.tenantId,
  });
  const entry = put(root, { ...made, ...m.over }, m.place);
  const eventId = m.eventId === undefined ? backfillKey(channel, n) : m.eventId;
  if (eventId !== null) markSlackEventSeen(root, eventId, entry.id);
  return entry;
}

const semantic = (content: string, tags: string[], over: Partial<MemoryEntry>): MemoryEntry => ({
  ...createMemory(content, { layer: Layer.Semantic, tags, tenantId: over.tenantId }),
  ...over,
});

/** What sleep joined from messages: open, with the union of their tags and the ids as parents. */
export const joinedNote = (of: readonly MemoryEntry[], over: Partial<MemoryEntry> = {}): MemoryEntry =>
  semantic(`joined payroll note of ${of.map((m) => m.id).join(' and ')}`, [...new Set(of.flatMap((m) => m.tags))], {
    source: 'consolidation',
    confidence: 'inferred',
    parents: of.map((m) => m.id),
    ...over,
  });

/** What a model drew from one row, under the scope of that row. */
export const factOf = (from: MemoryEntry, over: Partial<MemoryEntry> = {}): MemoryEntry =>
  semantic(`payroll fact of ${from.id}`, ['extracted', 'speaker:Ana'], {
    extractedFrom: from.id,
    dagLevel: 1,
    scope: from.scope,
    ...over,
  });

export const summaryOf = (over: Partial<MemoryEntry> = {}): MemoryEntry =>
  semantic('payroll summary of the facts of Ana', ['dag-summary', 'speaker:Ana'], {
    dagLevel: 2,
    descendantCount: 3,
    ...over,
  });

export function rewind(root: string): void {
  withDb(root, (db) => {
    db.exec("DELETE FROM meta WHERE key LIKE 'mirror_due:%' OR key = 'min_compatible_binary'");
    db.exec("UPDATE meta SET value = '71' WHERE key = 'schema_version'");
    db.exec('PRAGMA user_version = 71');
  });
}

/** The first open by the new version. */
export const update = (root: string): void => withDb(root, () => undefined);

export const metaOf = (root: string, key: string): string => withDb(root, (db) => getMeta(db, key));

interface StoredRow {
  readonly id: string;
  readonly scope: string | null;
  readonly parent: string | null;
}

/** Every row of every tenant by id, faded ones included. */
export function rowsById(root: string): Map<string, StoredRow> {
  // SAFETY: the SELECT names the three keys; id is NOT NULL in both tables.
  const rows = withDb(root, (db) =>
    db
      .prepare(
        `SELECT id, scope, dag_parent_id AS parent FROM memories UNION ALL
         SELECT id, json_extract(entry_json, '$.scope'), json_extract(entry_json, '$.dag_parent_id')
         FROM dormant_memories`,
      )
      .all(),
  ) as StoredRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** The scope of each named row, in the order given. */
export function scopesOf(root: string, rows: readonly MemoryEntry[]): (string | null | undefined)[] {
  const now = rowsById(root);
  return rows.map((row) => now.get(row.id)?.scope);
}

/** What the review of a held row says its scope was. */
export function heldScopeOf(root: string, id: string): string | null | undefined {
  // SAFETY: the SELECT names one nullable TEXT column.
  const row = withDb(root, (db) =>
    db.prepare('SELECT original_scope AS scope FROM memory_quarantine WHERE memory_id = ?').get(id),
  ) as { scope: string | null } | undefined;
  return row?.scope;
}
