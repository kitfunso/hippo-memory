// Step 72 closes each Slack channel that no row proves public, with every row that came from it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { retrieve } from '../../src/api/recall/recall.js';
import { getSchemaVersion } from '../../src/db/index.js';
import { v72 } from '../../src/db/migrations/v72.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { consolidate } from '../../src/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { makeOkFetcher } from '../_helpers/dag-rebuild.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot, openStoreAt } from '../_helpers/make-root.js';
import {
  factOf,
  heldScopeOf,
  joinedNote,
  metaOf,
  oldMessage,
  put,
  rewind,
  rowsById,
  scopesOf,
  slackTime,
  slackTs,
  summaryOf,
  update,
  withDb,
} from '../_helpers/old-slack-store.js';

const LEGACY = 'unknown:legacy';
const listed = (root: string): object[] => JSON.parse(metaOf(root, 'slack_closed_channels') || '[]');
const floor = (root: string): string => metaOf(root, 'min_compatible_binary');

let root: string;

beforeEach(() => {
  root = makeRoot('v72', { config: { replay: { count: 0 }, embeddings: { enabled: false } } });
});

function upgrade(): void {
  rewind(root);
  update(root);
}

describe('step 72, which channel closes', () => {
  it('shows no private message after the update', async () => {
    const rows = ['C0PRV', 'D0DIR', 'G0GRP'].map((channel) => oldMessage(root, channel, 1));
    const recalled = async () => (await retrieve(apiCtx(root), { query: 'payroll figure' })).results;
    expect(await recalled()).toHaveLength(3);
    upgrade();
    expect(await recalled()).toEqual([]);
    expect(scopesOf(root, rows)).toEqual(['slack:private:C0PRV', 'slack:private:D0DIR', 'slack:private:G0GRP']);
    expect(listed(root)).toEqual(
      ['C0PRV', 'D0DIR', 'G0GRP'].map((channel) => ({ tenantId: 'default', channel, rows: 1 })),
    );
  });

  it('keeps a channel open that had a live event', () => {
    const rows = [oldMessage(root, 'C1', 1), oldMessage(root, 'C1', 2, { eventId: 'Ev0AAA' })];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:public:C1', 'slack:public:C1']);
    expect(listed(root)).toEqual([]);
  });

  it('keeps a channel open whose import kept the Slack times', () => {
    const rows = [oldMessage(root, 'C1', 1), oldMessage(root, 'C1', 2, { over: { created: slackTime(2) } })];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:public:C1', 'slack:public:C1']);
  });

  it('takes a proof from a faded row and from a held one', () => {
    const rows = [
      oldMessage(root, 'C1', 1, { eventId: 'Ev1', place: 'faded' }),
      oldMessage(root, 'C2', 1, { eventId: 'Ev2', place: 'held' }),
    ];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:public:C1', 'quarantine:private:slack:public:C2']);
  });

  it('takes an edit with no channel_type as no proof', () => {
    const edit = `backfill:T1:C1:${slackTs(1)}:1700000009.000100`;
    const rows = [oldMessage(root, 'C1', 1, { eventId: edit, over: { created: slackTime(1) } })];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:private:C1']);
  });

  it('takes the key of one channel as no proof of another', () => {
    const eventId = `backfill:T1:C9:${slackTs(1)}`;
    const rows = [oldMessage(root, 'C1', 1, { eventId, over: { created: slackTime(1) } })];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:private:C1']);
  });

  it('never opens an id that starts with D or G', () => {
    const rows = [oldMessage(root, 'D1', 1, { eventId: 'Ev1' }), oldMessage(root, 'G1', 1, { eventId: 'Ev2' })];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:private:D1', 'slack:private:G1']);
  });

  it('closes a channel that a private row contradicts', () => {
    const rows = [
      oldMessage(root, 'C1', 1, { eventId: 'Ev1' }),
      oldMessage(root, 'C1', 2, { eventId: 'Ev2', over: { scope: 'slack:private:C1' } }),
    ];
    upgrade();
    expect(scopesOf(root, rows)).toEqual(['slack:private:C1', 'slack:private:C1']);
    expect(listed(root)).toEqual([{ tenantId: 'default', channel: 'C1', rows: 1 }]);
  });

  it('finds a channel that has only faded or only held rows', () => {
    const faded = oldMessage(root, 'C1', 1, { place: 'faded' });
    const held = oldMessage(root, 'C2', 1, { place: 'held' });
    upgrade();
    expect(scopesOf(root, [faded, held])).toEqual(['slack:private:C1', 'quarantine:private:slack:private:C2']);
    expect(heldScopeOf(root, held.id)).toBe('slack:private:C2');
  });
});

describe('step 72, what closes with a channel', () => {
  it('closes each row that came from a closed message', () => {
    const [one, two] = [oldMessage(root, 'C1', 1), oldMessage(root, 'C1', 2)];
    const retagged = joinedNote([one], { tags: ['ops'], parents: [] });
    const joined = put(root, joinedNote([one, two], { supersededBy: retagged.id }));
    const summary = put(root, summaryOf());
    const profile = put(root, summaryOf({ dagLevel: 3, content: 'payroll profile of Ana' }));
    put(root, { ...summary, dagParentId: profile.id });
    const editedFact = factOf(one, { extractedFrom: null, scope: null, content: 'payroll fact, edited' });
    const fact = put(root, factOf(one, { supersededBy: editedFact.id, dagParentId: summary.id }));
    const ofJoined = put(root, factOf(joined, { scope: null }));
    // The note and the source of this fact are gone; only the event log still names the source.
    const gone = oldMessage(root, 'C1', 3);
    withDb(root, (db) => {
      db.prepare("UPDATE memories SET kind = 'archived' WHERE id = ?").run(gone.id);
      db.prepare('DELETE FROM memories WHERE id = ?').run(gone.id);
    });
    const ofGone = put(root, factOf(gone, { scope: null }));
    put(root, retagged);
    put(root, editedFact);
    const keepsItsOwn = put(root, factOf(two, { scope: 'team:private:pay' }));
    upgrade();
    expect(scopesOf(root, [one, two, fact])).toEqual(Array(3).fill('slack:private:C1'));
    const legacy = [joined, retagged, summary, profile, editedFact, ofJoined, ofGone];
    expect(scopesOf(root, legacy)).toEqual(legacy.map(() => LEGACY));
    expect(scopesOf(root, [keepsItsOwn])).toEqual(['team:private:pay']);
    expect(listed(root)).toEqual([{ tenantId: 'default', channel: 'C1', rows: 10 }]);
  });

  it('closes a faded joined note, and leaves the note of an open channel', () => {
    const closed = oldMessage(root, 'C1', 1);
    const open = oldMessage(root, 'C2', 1, { eventId: 'Ev1' });
    const notes = [put(root, joinedNote([closed]), 'faded'), put(root, joinedNote([open]))];
    upgrade();
    expect(scopesOf(root, notes)).toEqual([LEGACY, null]);
  });

  it('closes the copy in the home store when no message is there', () => {
    const elsewhere = createMemory('gone', { tags: ['source:slack', 'channel:C1'] });
    const copy = put(root, joinedNote([elsewhere], { parents: [] }));
    upgrade();
    expect(scopesOf(root, [copy])).toEqual([LEGACY]);
    expect(listed(root)).toEqual([{ tenantId: 'default', channel: 'C1', rows: 1 }]);
  });

  it('cannot approve a held joined note of a closed channel into the open', async () => {
    const note = put(root, joinedNote([oldMessage(root, 'C1', 1)]), 'held');
    expect(heldScopeOf(root, note.id)).toBeNull();
    upgrade();
    expect([scopesOf(root, [note]), heldScopeOf(root, note.id)]).toEqual([[`quarantine:private:${LEGACY}`], LEGACY]);
    await sqliteStore(root).quarantine.decideQuarantined('default', note.id, 'approve', 'test');
    expect(scopesOf(root, [note])).toEqual([LEGACY]);
  });

  it("leaves a person's own note open that took in a held message", () => {
    const own = put(root, createMemory('payroll runs on Friday, and my own words'));
    const message = oldMessage(root, 'C1', 1, { place: 'held', over: { supersededBy: own.id } });
    upgrade();
    expect(scopesOf(root, [message, own])).toEqual(['quarantine:private:slack:private:C1', null]);
  });

  it('gives an open fact or topic summary below a closed summary a new one', async () => {
    const closed = oldMessage(root, 'C1', 1);
    const open = [1, 2, 3].map((n) => oldMessage(root, 'C2', n, { eventId: `Ev${n}` }));
    const profile = put(root, summaryOf({ dagLevel: 3, content: 'payroll profile of Ana' }));
    const mixed = put(root, summaryOf({ dagParentId: profile.id }));
    const topic = put(root, summaryOf({ dagParentId: profile.id, content: 'an open topic of Ana' }));
    put(root, factOf(closed, { dagParentId: mixed.id }));
    const facts = open.map((from) => put(root, factOf(from, { dagParentId: mixed.id, scope: null })));
    upgrade();
    expect(scopesOf(root, [mixed, profile, topic, ...facts])).toEqual([LEGACY, LEGACY, null, null, null, null]);
    expect([topic, ...facts].map((row) => rowsById(root).get(row.id)?.parent)).toEqual([null, null, null, null]);

    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    await consolidate(root, { fetcher: makeOkFetcher('a new payroll summary of the open facts') });
    const after = rowsById(root);
    const parents = new Set(facts.map((fact) => after.get(fact.id)?.parent));
    expect(parents.size).toBe(1);
    const [parent] = parents;
    expect([mixed.id, null, undefined]).not.toContain(parent);
    expect(after.get(parent ?? '')?.scope).toBeNull();
  });
});

describe('step 72, the rest of the store', () => {
  const ids = (): string[] => [...rowsById(root).keys()];

  it('empties each finished chat summary', () => {
    withDb(root, (db) => {
      const add = db.prepare(
        `INSERT INTO compactions (id, session_id, started_at, summary, items_json, status)
         VALUES (?, 's', 't', 'payroll', '[]', ?)`,
      );
      add.run('c1', 'done');
      add.run('c2', 'summarised');
    });
    upgrade();
    expect(
      withDb(root, (db) => db.prepare('SELECT id, summary, items_json FROM compactions ORDER BY id').all()),
    ).toEqual([
      { id: 'c1', summary: null, items_json: null },
      { id: 'c2', summary: 'payroll', items_json: '[]' },
    ]);
  });

  it('removes no memory at the update or at the next sleep', async () => {
    const messages = [1, 2].map((n) => oldMessage(root, 'C1', n));
    put(root, joinedNote(messages));
    put(root, factOf(messages[0]!));
    const before = ids();
    upgrade();
    expect(ids().sort()).toEqual([...before].sort());
    await consolidate(root);
    expect(ids()).toEqual(expect.arrayContaining(before));
  });

  it('writes the note files again with the new scope', () => {
    const message = oldMessage(root, 'C1', 1);
    const note = put(root, joinedNote([message]));
    rewind(root);
    openStoreAt(root).close();
    const file = (layer: string, { id }: MemoryEntry) => readFileSync(join(root, layer, `${id}.md`), 'utf8');
    expect(existsSync(join(root, 'episodic', `${message.id}.md`))).toBe(true);
    expect(file('episodic', message)).toContain('slack:private:C1');
    expect(file('semantic', note)).toContain(LEGACY);
  });

  it('changes nothing of a second tenant', () => {
    const mine = oldMessage(root, 'C1', 1);
    const proof = oldMessage(root, 'C1', 2, { tenantId: 'beta', eventId: 'Ev1' });
    const note = put(root, joinedNote([proof], { tenantId: 'beta' }));
    // Its links name the first tenant's row, which must carry nothing over.
    const linked = put(root, factOf(mine, { tenantId: 'beta', scope: null, dagParentId: mine.id }));
    const faded = put(root, factOf(mine, { tenantId: 'beta', scope: null }), 'faded');
    upgrade();
    expect(scopesOf(root, [mine])).toEqual(['slack:private:C1']);
    expect(scopesOf(root, [proof, note, linked, faded])).toEqual(['slack:public:C1', null, null, null]);
    expect(rowsById(root).get(linked.id)?.parent).toBe(mine.id);
    const due = withDb(root, (db) => db.prepare("SELECT key FROM meta WHERE key LIKE 'mirror_due:%'").all());
    expect(due).toEqual([{ key: `mirror_due:${mine.id}` }]);
    expect(listed(root)).toEqual([{ tenantId: 'default', channel: 'C1', rows: 1 }]);
  });

  it('changes nothing when it runs a second time', () => {
    const closed = [oldMessage(root, 'C1', 1), oldMessage(root, 'C1', 2, { place: 'faded' })];
    put(root, joinedNote(closed));
    oldMessage(root, 'C2', 1, { eventId: 'Ev1' });
    const dump = () =>
      withRaw((db) => [
        db.prepare('SELECT * FROM memories ORDER BY id').all(),
        db.prepare('SELECT * FROM dormant_memories ORDER BY id').all(),
        db.prepare("SELECT * FROM meta WHERE key = 'slack_closed_channels'").all(),
      ]);
    upgrade();
    const first = dump();
    upgrade();
    expect(dump()).toEqual(first);
  });

  it('stays at version 71 when the step stops', () => {
    const row = oldMessage(root, 'C1', 1);
    rewind(root);
    withRaw((db) =>
      db.exec(`CREATE TRIGGER stop_the_step BEFORE UPDATE OF scope ON memories
        BEGIN SELECT RAISE(ABORT, 'the disk stopped'); END`),
    );
    expect(() => update(root)).toThrow('the disk stopped');
    withRaw((db) => {
      expect(getSchemaVersion(db)).toBe(71);
      expect(db.prepare('SELECT scope FROM memories WHERE id = ?').get(row.id)).toEqual({ scope: 'slack:public:C1' });
      expect(db.prepare("SELECT key FROM meta WHERE key = 'slack_closed_channels'").all()).toEqual([]);
      db.exec('DROP TRIGGER stop_the_step');
    });
    update(root);
    expect(scopesOf(root, [row])).toEqual(['slack:private:C1']);
  });

  it('changes nothing in a store with no Slack row', () => {
    put(root, createMemory('a plain payroll note', { tags: ['ops'] }));
    put(root, createMemory('an issue', { tags: ['source:github'], scope: 'github:public:acme/x' }), 'faded');
    rewind(root);
    const dump = () =>
      withRaw((db) => [
        db.prepare('SELECT * FROM memories').all(),
        db.prepare('SELECT * FROM dormant_memories').all(),
        db.prepare("SELECT * FROM meta WHERE key != 'schema_version' ORDER BY key").all(),
      ]);
    const before = dump();
    const { statements } = withRaw((db) => {
      db.exec('BEGIN');
      const recorded = recordStatements(() => v72.up(db));
      db.exec('ROLLBACK');
      return recorded;
    });
    expect(statements.filter((sql) => sql.includes('tags_json'))).toHaveLength(1);
    update(root);
    expect(dump()).toEqual(before);
  });

  it('refuses 3.20.0 after a channel closed or an import ran', async () => {
    oldMessage(root, 'C1', 1, { eventId: 'Ev1' });
    upgrade();
    expect([floor(root), listed(root)]).toEqual(['3.21.0', []]);

    const imported = makeRoot('v72-import');
    const at = { tenantId: 'default', channelId: 'C1' };
    await sqliteStore(imported).connectorEvents.setChannelScope?.(at, true);
    expect(floor(imported)).toBe('3.21.0');
  });

  it('counts a damaged tag list or faded row as no Slack row, and goes on', () => {
    const row = oldMessage(root, 'C1', 1);
    withDb(root, (db) => {
      db.exec(`INSERT INTO dormant_memories (tenant_id, id, content, entry_json, reason, strength, dormant_at)
        VALUES ('default', 'mem_bad', 'x', '{source:slack', 'decay', 0.1, 't')`);
      db.prepare("UPDATE memories SET tags_json = '[source:slack' WHERE id = ?").run(row.id);
    });
    upgrade();
    expect(withDb(root, (db) => db.prepare('SELECT scope FROM memories').all())).toEqual([
      { scope: 'slack:private:C1' },
    ]);
  });
});

function withRaw<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = new DatabaseSync(getHippoDbPath(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
