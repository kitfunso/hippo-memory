import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openHippoDb, closeHippoDb, getHippoDbPath, type DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { requireGroup } from '../../src/base/ports/store.js';
import { cutNames, matches } from '../../src/base/records/person-name.js';
import { placeOf } from '../../src/store/sqlite/maintenance/person-places.js';
import { StoreNotPortedError } from '../../src/base/util/store-blocked.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';

const NAME = 'Anouk Verhaeghe';
const NOTE = `${NAME} likes the Cedar plan`;

function find(root: string, names: string[] = [NAME], ids: string[] = [], tenant = 'default') {
  const person = requireGroup(sqliteStore(root), 'person');
  return person.find(tenant, { names, ids });
}

function withDb<T>(root: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function note(root: string, content: string, extra: Partial<Parameters<typeof createMemory>[1]> = {}): string {
  const entry = createMemory(content, { kind: 'raw', ...extra });
  writeEntry(root, entry);
  return entry.id;
}

interface Col {
  name: string;
  type: string;
  notnull: number;
  dflt: unknown;
  pk: number;
}

function schema(db: DatabaseSyncLike): Array<{ table: string; cols: Col[] }> {
  // SAFETY: each SELECT here names the columns of its row type.
  const tables = db
    .prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>;
  return tables.map(({ name }) => ({
    table: name,
    // SAFETY: the SELECT names every key of Col.
    cols: db
      .prepare(`SELECT name, type, "notnull", dflt_value AS dflt, pk FROM pragma_table_info(?)`)
      .all(name) as Col[],
  }));
}

const isText = (c: Col): boolean => !/INT|REAL|FLOA|DOUB|BLOB/i.test(c.type);

/** One row with `NAME` in `column`; every other column that must hold a value gets one no name is in. */
function plant(db: DatabaseSyncLike, table: string, cols: Col[], column: string, n: number): void {
  const values: Record<string, string | number | Uint8Array> = {};
  for (const c of cols) {
    if (c.name === column) values[c.name] = `about ${NAME} here`;
    else if (c.name === 'tenant_id') values[c.name] = 'default';
    else if (c.name === 'key_id' && table === 'api_key_scope_grants') values[c.name] = 'key-planted';
    else if ((c.notnull && c.dflt === null) || c.pk) {
      if (c.pk && c.type === 'INTEGER' && cols.filter((x) => x.pk).length === 1) continue;
      values[c.name] = isText(c) ? `v${n}` : c.type === 'BLOB' ? new Uint8Array([0]) : n;
    }
  }
  const names = Object.keys(values);
  db.prepare(
    `INSERT INTO "${table}" (${names.map((k) => `"${k}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  ).run(...Object.values(values));
}

/** A store whose rows can be set to anything: no trigger, no check, no foreign key. */
function loosen(db: DatabaseSyncLike): void {
  // SAFETY: the SELECT names `name`.
  const triggers = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as Array<{ name: string }>;
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
}

describe('find', () => {
  it('finds the name in every text column of the newest schema; a new column without a way in the list fails the test', async () => {
    const root = makeRoot('person-columns');
    const planted: Array<{ table: string; column: string }> = [];
    withDb(root, (db) => {
      loosen(db);
      db.prepare(
        `INSERT INTO api_keys (key_id, key_hash, tenant_id, created_at, role) VALUES ('key-planted', 'h', 'default', 't', 'admin')`,
      ).run();
      let n = 0;
      for (const { table, cols } of schema(db)) {
        for (const c of cols.filter((x) => isText(x) && x.name !== 'tenant_id')) {
          plant(db, table, cols, c.name, (n += 1));
          planted.push({ table, column: c.name });
        }
      }
    });
    expect(planted.filter((p) => !placeOf(p.table, p.column))).toEqual([]);
    const { hits, personal } = await find(root);
    const found = new Set(hits.map((h) => `${h.table}.${h.column}`));
    expect(planted.filter((p) => !found.has(`${p.table}.${p.column}`))).toEqual([]);
    expect(personal).toBe(0);
  });

  it('names a column that is not in the list as not changed, with its table, column and id', async () => {
    const root = makeRoot('person-new-column');
    const id = note(root, 'the Birch build is green');
    withDb(root, (db) => {
      db.exec('ALTER TABLE memories ADD COLUMN nickname TEXT');
      db.prepare('UPDATE memories SET nickname = ? WHERE id = ?').run(NAME, id);
    });
    expect((await find(root)).hits).toEqual([{ table: 'memories', column: 'nickname', id, action: 'stays' }]);
  });

  it('says what happens at each hit: the name, the JSON, the row, or not changed', async () => {
    const root = makeRoot('person-actions');
    const id = note(root, NOTE, { tags: [`about:${NAME}`], source: NAME });
    withDb(root, (db) => {
      db.prepare(
        `INSERT INTO raw_archive (memory_id, archived_at, reason, payload_json) VALUES ('mem_gone', 't', ?, ?)`,
      ).run(`asked by ${NAME}`, JSON.stringify({ content: NOTE, tenant_id: 'default' }));
    });
    const rows = (await find(root)).hits.map((h) => `${h.table}.${h.column}=${h.action}:${h.id}`).sort();
    expect(rows).toEqual([
      `memories.content=name:${id}`,
      `memories.source=stays:${id}`,
      `memories.tags_json=json:${id}`,
      'raw_archive.payload_json=row:1',
      'raw_archive.reason=name:1',
    ]);
  });

  it('matches an id column by a given id and by its bare form, and no other column by an id', async () => {
    const root = makeRoot('person-ids');
    const a = note(root, 'Cedar notes', { owner: 'user:anouk' });
    const b = note(root, 'Alder notes', { owner: 'anouk' });
    note(root, 'the user:anouk key is old');
    withDb(root, (db) => {
      db.prepare(
        `INSERT INTO private_reads (tenant_id, owner, scope, last_read_at) VALUES ('default', 'anouk' || char(10) || 'w', 'slack:private:C1', 't')`,
      ).run();
    });
    const { hits } = await find(root, [NAME], ['user:anouk']);
    expect(hits.map((h) => `${h.table}.${h.column}=${h.action}`).sort()).toEqual([
      'memories.owner=id',
      'memories.owner=id',
      'private_reads.owner=row',
    ]);
    expect(hits.map((h) => h.id)).toEqual(expect.arrayContaining([a, b]));
  });

  it('finds a given id in the owner or source that a faded or archived copy holds', async () => {
    const root = makeRoot('person-copy-ids');
    withDb(root, (db) => {
      const fade = db.prepare(
        `INSERT INTO dormant_memories (tenant_id, id, content, entry_json, reason, strength, dormant_at)
         VALUES ('default', ?, 'Cedar', ?, 'faded', 0.1, 't')`,
      );
      fade.run('mem_owner', JSON.stringify({ owner: 'user:anouk', source: 'cli' }));
      fade.run('mem_source', JSON.stringify({ source: 'anouk' }));
      fade.run('mem_other', JSON.stringify({ owner: 'user:bram', content: 'user:anouk' }));
      db.prepare(
        `INSERT INTO raw_archive (memory_id, archived_at, reason, payload_json) VALUES ('mem_gone', 't', 'r', ?)`,
      ).run(JSON.stringify({ owner: 'user:anouk' }));
    });
    const { hits } = await find(root, [NAME], ['user:anouk']);
    expect(hits.map((h) => `${h.table}.${h.column}=${h.action}:${h.id}`).sort()).toEqual([
      'dormant_memories.entry_json=id:mem_owner',
      'dormant_memories.entry_json=id:mem_source',
      'raw_archive.payload_json=stays:1',
    ]);
  });

  it('reads the parsed strings of a JSON column, not its raw text', async () => {
    const root = makeRoot('person-json');
    const id = note(root, 'Birch');
    withDb(root, (db) => {
      db.prepare('UPDATE memories SET tags_json = ? WHERE id = ?').run(
        '["Zo\\u00eb Peeters","a\\nAnouk Verhaeghe"]',
        id,
      );
    });
    expect((await find(root, ['Zoë Peeters'])).hits).toMatchObject([{ column: 'tags_json', id }]);
    expect((await find(root)).hits).toMatchObject([{ column: 'tags_json', id }]);
  });

  it('counts a personal note of another person and never lists it', async () => {
    const root = makeRoot('person-personal');
    const open = note(root, NOTE);
    note(root, `${NAME} said so`, { scope: 'personal:private:user:bram' });
    note(root, 'no name in this one', { scope: 'personal:private:user:anouk' });
    note(root, 'no name either', { scope: 'personal:private:user:bram' });
    note(root, `held: ${NAME}`, { scope: 'quarantine:private:personal:private:user:bram' });
    const theirs = 'personal:private:user:bram';
    withDb(root, (db) => {
      const copy = JSON.stringify({ scope: theirs, content: NOTE, tenant_id: 'default' });
      db.prepare(
        `INSERT INTO dormant_memories (tenant_id, id, content, entry_json, reason, strength, dormant_at)
         VALUES ('default', 'mem_faded', ?, ?, 'faded', 0.1, 't')`,
      ).run(NOTE, copy);
      db.prepare(
        `INSERT INTO raw_archive (memory_id, archived_at, reason, payload_json) VALUES ('mem_archived', 't', ?, ?)`,
      ).run(NAME, copy);
      db.prepare(
        `INSERT INTO memory_quarantine (memory_id, tenant_id, reason, original_scope, status, quarantined_at)
         VALUES ('mem_held', 'default', ?, ?, 'pending', 't')`,
      ).run(NAME, theirs);
      db.prepare(
        `INSERT INTO session_events (session_id, event_type, content, source, metadata_json, created_at, tenant_id, scope)
         VALUES ('s', 'note', 'no name here', 'x', '{}', 't', 'default', 'personal:private:user:anouk')`,
      ).run();
    });
    const found = await find(root, [NAME], ['user:anouk']);
    expect(found.hits.map((h) => h.id)).toEqual([open]);
    expect(found.personal).toBe(6);
  });

  it('counts notes and records that hold only one word of the name, and does not take them', async () => {
    const root = makeRoot('person-one-word');
    note(root, 'Anouk ships on Friday');
    note(root, 'the Verhaeghe account');
    note(root, `Anouk and ${NAME} agreed`);
    note(root, 'Anoukia is a town');
    note(root, 'Anouk again, in private', { scope: 'personal:private:user:bram' });
    note(root, 'Anouk likes tabs', { owner: 'user:anouk' });
    note(root, 'the Cedar plan', { owner: 'user:anouk' });
    const folder = note(root, 'the Alder plan');
    withDb(root, (db) => db.prepare(`UPDATE memories SET origin_project = 'anouk-site' WHERE id = ?`).run(folder));
    withDb(root, (db) => {
      db.prepare(
        `INSERT INTO decisions (tenant_id, decision_text, status, created_at) VALUES ('default', 'ask Verhaeghe first', 'active', 't')`,
      ).run();
      db.prepare(
        `INSERT INTO session_events (session_id, event_type, content, source, metadata_json, created_at, tenant_id) VALUES ('s', 'note', 'Anouk', 'x', '{}', 't', 'default')`,
      ).run();
    });
    const found = await find(root, [NAME], ['user:anouk']);
    expect(found.hits.map((h) => h.column).sort()).toEqual(['content', 'owner', 'owner']);
    expect(found.oneWord).toBe(4);
  });

  it('finds nothing of a second company on the same store', async () => {
    const root = makeRoot('person-tenants');
    note(root, NOTE, { tenantId: 'birch' });
    note(root, 'Anouk alone', { tenantId: 'birch' });
    note(root, `${NAME} private`, { tenantId: 'birch', scope: 'personal:private:user:bram' });
    withDb(root, (db) => {
      db.prepare(`INSERT INTO raw_archive (memory_id, archived_at, reason, payload_json) VALUES ('m', 't', ?, ?)`).run(
        NAME,
        JSON.stringify({ tenant_id: 'birch' }),
      );
      db.prepare(
        `INSERT INTO api_keys (key_id, key_hash, tenant_id, label, created_at, role) VALUES ('k', 'h', 'birch', ?, 't', 'admin')`,
      ).run(NAME);
      db.prepare(`INSERT INTO api_key_scope_grants (key_id, scope, granted_at) VALUES ('k', ?, 't')`).run(
        `slack:private:${NAME}`,
      );
    });
    const nothing = { hits: [], goes: [], mergedIds: [], recorded: [], oneWord: 0, personal: 0 };
    expect(await find(root)).toEqual(nothing);
    expect((await find(root, [NAME], [], 'birch')).hits.length).toBeGreaterThan(3);
  });

  it('takes the host rows that sleep and the connectors write as no second company', async () => {
    const root = makeRoot('person-reserved');
    withDb(root, (db) => {
      db.prepare(`INSERT INTO meta (key, value) VALUES ('owner_name', ?)`).run(NAME);
      db.prepare(
        `INSERT INTO audit_log (ts, tenant_id, actor, op) VALUES ('t', '__host__', 'cli', 'consolidate')`,
      ).run();
      db.prepare(
        `INSERT INTO slack_dlq (tenant_id, raw_payload, error, received_at) VALUES ('__unroutable__', '{}', ?, 't')`,
      ).run(`no team for ${NAME}`);
    });
    const tables = async () => (await find(root)).hits.map((h) => h.table).sort();
    expect(await tables()).toEqual(['meta', 'slack_dlq']);
    note(root, 'the Alder job', { tenantId: 'birch' });
    expect(await tables()).toEqual([]);
  });

  it('takes a sleep run and a conflict as their notes company, not as the default one', async () => {
    const root = makeRoot('person-unstamped');
    const a = note(root, 'the Alder job', { tenantId: 'acme' });
    const b = note(root, 'the Birch job', { tenantId: 'acme' });
    withDb(root, (db) => {
      db.prepare(`INSERT INTO meta (key, value) VALUES ('owner_name', ?)`).run(NAME);
      db.prepare(`INSERT INTO consolidation_runs (timestamp, decayed, merged, removed) VALUES ('t', 0, 0, 0)`).run();
      db.prepare(
        `INSERT INTO memory_conflicts (memory_a_id, memory_b_id, reason, score, status, detected_at, updated_at)
         VALUES (?, ?, ?, 1, 'open', 't', 't')`,
      ).run(a, b, `${NAME} said both`);
    });
    const tables = async (tenant: string) => (await find(root, [NAME], [], tenant)).hits.map((h) => h.table).sort();
    expect(await tables('acme')).toEqual(['memory_conflicts', 'meta']);
    expect(await tables('default')).toEqual([]);
  });

  it('reads an archived row of an unknown company as the default one', async () => {
    const root = makeRoot('person-unknown-tenant');
    withDb(root, (db) => {
      db.prepare(`INSERT INTO meta (key, value) VALUES ('owner_name', ?)`).run(NAME);
      db.prepare(`INSERT INTO raw_archive (memory_id, archived_at, reason, payload_json) VALUES ('m', 't', ?, ?)`).run(
        NAME,
        JSON.stringify({ tenant_id: 'unknown' }),
      );
    });
    expect((await find(root)).hits.map((h) => `${h.table}.${h.column}`).sort()).toEqual([
      'meta.value',
      'raw_archive.reason',
    ]);
  });

  it('searches and names meta when the store holds one tenant, and not when it holds two', async () => {
    const root = makeRoot('person-meta');
    withDb(root, (db) => db.prepare(`INSERT INTO meta (key, value) VALUES ('owner_name', ?)`).run(NAME));
    expect((await find(root)).hits).toEqual([{ table: 'meta', column: 'value', id: 'owner_name', action: 'stays' }]);
    note(root, 'the Alder job', { tenantId: 'birch' });
    expect((await find(root)).hits).toEqual([]);
  });

  it('the look changes nothing: every table and the list of files are the same after it', async () => {
    const root = makeRoot('person-read');
    note(root, NOTE);
    const snapshot = () => ({
      files: readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((f) => !/hippo\.db-(wal|shm)$/.test(f))
        .sort(),
      rows: withDb(root, (db) => schema(db).map(({ table }) => db.prepare(`SELECT * FROM "${table}"`).all())),
    });
    const before = snapshot();
    expect((await find(root)).hits.length).toBe(1);
    expect(snapshot()).toEqual(before);
  });

  it('the look on a store of an older layout gives the same list as on the newest one', async () => {
    const oldRoot = makeRoot('person-old', { init: false });
    const old = new DatabaseSync(getHippoDbPath(oldRoot));
    old.exec(`CREATE TABLE memories (id TEXT PRIMARY KEY, created TEXT NOT NULL, last_retrieved TEXT NOT NULL,
      retrieval_count INTEGER NOT NULL, strength REAL NOT NULL, half_life_days REAL NOT NULL, layer TEXT NOT NULL,
      tags_json TEXT NOT NULL, emotional_valence TEXT NOT NULL, schema_fit REAL NOT NULL, source TEXT NOT NULL,
      outcome_score REAL, conflicts_with_json TEXT NOT NULL, pinned INTEGER NOT NULL, confidence TEXT NOT NULL,
      content TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE consolidation_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
      decayed INTEGER NOT NULL, merged INTEGER NOT NULL, removed INTEGER NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1'); PRAGMA user_version = 1;`);
    const rows = [
      ['mem_old_1', NOTE, '["about:anouk.verhaeghe"]'],
      ['mem_old_2', 'Anouk alone', '[]'],
    ];
    const insert = (db: DatabaseSyncLike) => {
      for (const [id, content, tags] of rows) {
        db.prepare(
          `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json,
          emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content)
          VALUES (?, '2026-01-01', '2026-01-01', 0, 1, 7, 'episodic', ?, 'neutral', 0.5, 'cli', '[]', 0, 'verified', ?)`,
        ).run(id!, tags!, content!);
      }
    };
    insert(old);
    old.close();
    const newRoot = makeRoot('person-new');
    withDb(newRoot, insert);
    const listOf = async (root: string) => {
      const found = await find(root);
      return { ...found, hits: found.hits.map((h) => `${h.table}.${h.column}:${h.id}`).sort() };
    };
    const onNew = await listOf(newRoot);
    expect(onNew).toEqual({
      hits: ['memories.content:mem_old_1', 'memories.tags_json:mem_old_1'],
      oneWord: 1,
      personal: 0,
      goes: ['mem_old_1'],
      mergedIds: [],
      recorded: [],
    });
    expect(await listOf(oldRoot)).toEqual(onNew);
  });

  it.each(['', 'a', 'Al', 'Z\u00e9', 'Ze\u0301', 'X9', 'J.', '2026'])(
    'refuses the name "%s", of two letters or fewer',
    async (name) => {
      const root = makeRoot('person-short');
      await expect(find(root, [name])).rejects.toThrow('at least three letters');
    },
  );

  it.each(['王明', '明', '김민', 'Li Na'])('does not refuse %s', async (name) => {
    const root = makeRoot('person-short-ok');
    note(root, `ask ${name} today`);
    expect((await find(root, [name])).hits).toHaveLength(1);
  });

  it.each([
    ['Zo\u00eb', 'Zoe\u0308', true],
    ['Anouk', '\uff21\uff4e\uff4f\uff55\uff4b', true],
    ['\uae30\ubbf8', '\u3131\u3163\u3141\u3163', false],
  ])('the look finds what the cut can cut: "%s" written as "%s"', async (name, written, found) => {
    const root = makeRoot('person-forms');
    note(root, `ask ${written} today`);
    expect((await find(root, [name])).hits).toHaveLength(found ? 1 : 0);
    expect(cutNames(written, [name], '#')).toBe(found ? '#' : written);
  });

  it('a store without the person group gives the refusal', () => {
    expect(() => requireGroup(portOnlyStore(makeRoot('person-none')), 'person')).toThrow(StoreNotPortedError);
  });
});

describe('names', () => {
  it.each([
    ['Ann', 'the annual report', false],
    ['Ann', 'Joann left', false],
    ['Ann', 'ask Ann.', true],
    ['Ann', 'ask Ann2', false],
    ['Zo\u00eb', 'Zo\u00eb came', true],
    ['Zo\u00eb', 'Zoe\u0308 came', true],
    ['Zoe\u0308', 'Zo\u00eb came', true],
    ['Zo\u00eb', 'ZOE came', true],
    ['Zo\u00eb', 'Zoey came', false],
    ['a.b(c', 'see a.b(c now', true],
    ['a.b(c', 'see axb(c now', false],
    ['a.b(c', 'see a b(c now', false],
    ['Anne-Marie Dupont', 'anne.marie.dupont wrote', true],
    ['Anne-Marie Dupont', 'Dupont, Anne Marie', true],
    ["Siobhan O'Brien", 'Siobhan O’Brien called', true],
    ['王明', '昨天王明来了', true],
    ['山田 太郎', '山田太郎さん', true],
    ['김민', '김믿음', false],
    ['Anouk', 'Ａｎｏｕｋ', true],
    ['अनु', 'अनुज', false],
    ['अनु', 'अनु आई', true],
    ['J. Verhaeghe', 'mail j.verhaeghe@example.com', true],
    ['J. Verhaeghe', 'J Verhaeghe wrote', true],
    ['J. Verhaeghe', 'Jan Verhaeghe wrote', false],
    ['Anouk M. Verhaeghe', 'anouk.m.verhaeghe@example.com', true],
    ['\u0141ucja Birch', 'lucja.birch@example.com', true],
    ['S\u00f8ren Alder', 'Soren Alder', true],
  ])('"%s" against "%s" is %s', (name, text, expected) => {
    expect(matches(text, [name])).toBe(expected);
  });

  it.each([
    ['mail anouk.verhaeghe@example.com now', 'mail [removed]@example.com now'],
    ['branch anouk-verhaeghe/fix', 'branch [removed]/fix'],
    ['anouk_verhaeghe_2', '[removed]_2'],
    ['by Verhaeghe, Anouk.', 'by [removed].'],
    ['Anouk  VERHAEGHE and Anouk\nVerhaeghe', '[removed] and [removed]'],
    ['Mr. Verhaeghe, Anouk Verhaeghe said', 'Mr. [removed] said'],
    ['İrem and Anouk Verhaeghe', 'İrem and [removed]'],
    ['Anouk Verhaeghe\u0301 came', '[removed] came'],
    ['Anouk alone stays', 'Anouk alone stays'],
  ])('finds the forms of a name and cuts only the name: %s', (text, cut) => {
    expect(cutNames(text, [NAME], '[removed]')).toBe(cut);
  });

  it('cuts "Zoë" whole when its accent is a code point of its own', () => {
    expect(cutNames('hi Zoe\u0308!', ['Zoe'], '[removed]')).toBe('hi [removed]!');
  });
});
