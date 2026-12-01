import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { arr, both, forAll, int, map, oneOf, str, type Gen } from './property.js';
import { Seeder } from './schema-fill.js';
import { attempt, rolledBack, type SqlParam } from './schema-stores.js';
import { derived, given, product, updateOf, type TriggerModel } from './trigger-model.js';

type TextOp =
  | { readonly op: 'insert'; readonly content: string; readonly tags: string }
  | { readonly op: 'content' | 'tags' | 'both'; readonly at: number; readonly text: string }
  | { readonly op: 'other' | 'same' | 'delete'; readonly at: number };

type Mix = 'insert' | 'update' | 'delete';

const MIXES = new Map<Mix, readonly TextOp['op'][]>([
  ['insert', ['insert']],
  ['update', ['insert', 'content', 'tags', 'both', 'other', 'same']],
  ['delete', ['insert', 'delete']],
]);

const TEXTS = ['abc', 'bc a'] as const;
const SPOTS = [0, 1] as const;
const DEPTH = 3;

function opsOf(name: TextOp['op']): TextOp[] {
  if (name === 'insert') {
    return product(TEXTS, TEXTS).map(([content, tags]): TextOp => ({ op: name, content, tags: `["${tags}"]` }));
  }
  if (name === 'content' || name === 'both') {
    return product(SPOTS, TEXTS).map(([at, text]): TextOp => ({ op: name, at, text }));
  }
  if (name === 'tags') {
    return product(SPOTS, TEXTS).map(([at, text]): TextOp => ({ op: name, at, text: `["${text}"]` }));
  }
  return SPOTS.map((at): TextOp => ({ op: name, at }));
}

const text = str('abcxyz ', 3, 10);
const at = int(0, 3);
const DRAWS = new Map<TextOp['op'], Gen<TextOp>>([
  ['insert', map(both(text, text), ([content, tags]): TextOp => ({ op: 'insert', content, tags: `["${tags}"]` }))],
  ['content', map(both(at, text), ([i, value]): TextOp => ({ op: 'content', at: i, text: value }))],
  ['tags', map(both(at, text), ([i, value]): TextOp => ({ op: 'tags', at: i, text: `["${value}"]` }))],
  ['both', map(both(at, text), ([i, value]): TextOp => ({ op: 'both', at: i, text: value }))],
  ['other', map(at, (i): TextOp => ({ op: 'other', at: i }))],
  ['same', map(at, (i): TextOp => ({ op: 'same', at: i }))],
  ['delete', map(at, (i): TextOp => ({ op: 'delete', at: i }))],
]);

const SAMPLE_SEED = 1130;
const SAMPLE_RUNS = 60;

type Live = Map<string, SqlParam>[];

interface Path {
  readonly steps: readonly TextOp[];
  readonly live: Live;
  readonly fixture: Live;
}

function rowidOf(db: DatabaseSyncLike, id: SqlParam): number {
  // SAFETY: the SELECT names one INTEGER column, rowid.
  return (db.prepare('SELECT rowid FROM main.memories WHERE id = ?').get(id) as { rowid: number }).rowid;
}

function matched(db: DatabaseSyncLike, column: string, probe: string): number[] {
  const phrase = `${column}: "${probe.replaceAll('"', '""')}"`;
  // SAFETY: the SELECT names one INTEGER column, rowid.
  const rows = db.prepare('SELECT rowid FROM main.memories_trigram WHERE memories_trigram MATCH ?').all(phrase) as {
    rowid: number;
  }[];
  return rows.map((row) => row.rowid).sort((a, b) => a - b);
}

function holding(live: Live, column: string, probe: string): number[] {
  return live
    .filter((row) => String(row.get(column)).toLowerCase().includes(probe.toLowerCase()))
    .map((row) => Number(row.get('rowid')))
    .sort((a, b) => a - b);
}

function checkIndex(db: DatabaseSyncLike, path: Path): void {
  const { steps } = path;
  const integrity = attempt(
    db,
    `INSERT INTO main.memories_trigram(memories_trigram, rank) VALUES ('integrity-check', 1)`,
  );
  expect({ steps, integrity }).toEqual({ steps, integrity: null });
  for (const row of path.live) {
    for (const column of ['content', 'tags_json']) {
      const probe = String(row.get(column)).slice(0, 3);
      const found = matched(db, column, probe);
      const expected = holding([...path.fixture, ...path.live], column, probe);
      expect({ steps, column, probe, found }).toEqual({ steps, column, probe, found: expected });
    }
  }
}

function applyText(db: DatabaseSyncLike, seeder: Seeder, path: Path, step: TextOp): Path {
  const live = path.live.map((row) => new Map(row));
  const steps = [...path.steps, step];
  if (step.op === 'insert') {
    const row = new Map(
      seeder.row(
        'memories',
        given([
          ['content', step.content],
          ['tags_json', step.tags],
        ]),
      ),
    );
    const rowid = rowidOf(db, row.get('id')!);
    row.set('rowid', rowid);
    return { steps, live: [...live, row], fixture: path.fixture };
  }
  const row = live[step.at % Math.max(live.length, 1)];
  if (row === undefined) return { ...path, steps };
  if (step.op === 'delete') {
    expect(attempt(db, 'DELETE FROM main.memories WHERE id = ?', [row.get('id')!])).toBeNull();
    return { steps, live: live.filter((kept) => kept !== row), fixture: path.fixture };
  }
  const set = new Map<string, SqlParam>();
  if (step.op === 'content' || step.op === 'both') set.set('content', step.text);
  if (step.op === 'tags') set.set('tags_json', step.text);
  if (step.op === 'both') set.set('tags_json', `["${step.text}"]`);
  if (step.op === 'other') set.set('strength', 0.25);
  if (step.op === 'same') set.set('content', row.get('content')!);
  const write = updateOf(db, 'memories', row, set);
  expect({ steps, write }).toEqual({ steps, write: { error: null, landed: true } });
  for (const [column, value] of set) row.set(column, value);
  return { steps, live, fixture: path.fixture };
}

function existing(db: DatabaseSyncLike): Live {
  // SAFETY: the SELECT names three columns: rowid, content and tags_json.
  const rows = db.prepare('SELECT rowid, content, tags_json FROM main.memories').all() as {
    rowid: number;
    content: string;
    tags_json: string;
  }[];
  return rows.map(
    (row) =>
      new Map<string, SqlParam>([
        ['rowid', row.rowid],
        ['content', row.content],
        ['tags_json', row.tags_json],
      ]),
  );
}

function explore(db: DatabaseSyncLike, seeder: Seeder, path: Path, mix: readonly TextOp['op'][]): number {
  if (path.steps.length === DEPTH) return 0;
  const names = path.steps.length === 0 ? ['insert' as const] : mix;
  let visited = 0;
  for (const step of names.flatMap(opsOf)) {
    db.exec(`SAVEPOINT text_${path.steps.length}`);
    try {
      const next = applyText(db, seeder, path, step);
      checkIndex(db, next);
      visited += 1 + explore(db, seeder, next, mix);
    } finally {
      db.exec(`ROLLBACK TO text_${path.steps.length}`);
      db.exec(`RELEASE text_${path.steps.length}`);
    }
  }
  return visited;
}

export function trigramIndex(mix: Mix): TriggerModel {
  const names = MIXES.get(mix)!;
  const drawn = map(
    both(DRAWS.get('insert')!, arr(oneOf(names.map((name) => DRAWS.get(name)!)), 1, 6)),
    ([first, rest]) => [first, ...rest],
  );
  return {
    messages: [],
    drive: async (db) => {
      const start: Path = { steps: [], live: [], fixture: existing(db) };
      const visited = rolledBack(db, () => explore(db, new Seeder(db), start, names));
      await forAll(SAMPLE_SEED, SAMPLE_RUNS, drawn, (sequence) =>
        rolledBack(db, () => {
          const seeder = new Seeder(db);
          let path = start;
          for (const step of sequence) {
            path = applyText(db, seeder, path, step);
            checkIndex(db, path);
          }
        }),
      );
      return { allowed: visited, raised: new Set() };
    },
  };
}

const HASHES = [null, 7] as const;
const WRITTEN = ['unset', 'old', null, 9] as const;

function hashOf(db: DatabaseSyncLike, id: SqlParam): number | null {
  // SAFETY: the SELECT names one INTEGER column, duplicate_hash.
  return (
    db.prepare('SELECT duplicate_hash FROM main.memories WHERE id = ?').get(id) as { duplicate_hash: number | null }
  ).duplicate_hash;
}

export function duplicateHashStale(): TriggerModel {
  return derived(product(product(HASHES, [false, true]), WRITTEN), (db, seeder, [[old, changed], written]) => {
    const bystander = seeder.row('memories', given([['duplicate_hash', HASHES[1]]]));
    const memory = seeder.row('memories', given([['duplicate_hash', old]]));
    const set = new Map<string, SqlParam>([['content', changed ? 'a changed text' : memory.get('content')!]]);
    const value = written === 'unset' || written === 'old' ? old : written;
    if (written !== 'unset') set.set('duplicate_hash', value);
    expect(updateOf(db, 'memories', memory, set).error).toBeNull();
    const after = hashOf(db, memory.get('id')!);
    const kept = hashOf(db, bystander.get('id')!);
    const cleared = changed && old !== null && value === old;
    expect({ old, changed, written, after, kept }).toEqual({
      old,
      changed,
      written,
      after: cleared ? null : value,
      kept: HASHES[1],
    });
  });
}

const SUBSETS: readonly (readonly number[])[] = [[], [0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]];

export function vectorsFollowDelete(): TriggerModel {
  return derived(SUBSETS, (db, seeder, chosen) => {
    const ids = [0, 1, 2].map(() => seeder.row('memories').get('id')!);
    const orphan = `no-such-memory-${seeder.next()}`;
    for (const id of [...ids, orphan]) seeder.row('memory_vectors', given([['memory_id', id]]));
    const gone = new Set(chosen.map((i) => ids[i]!));
    for (const id of gone) expect(attempt(db, 'DELETE FROM main.memories WHERE id = ?', [id])).toBeNull();
    // SAFETY: the SELECT names one TEXT column, memory_id.
    const kept = db.prepare('SELECT memory_id FROM main.memory_vectors ORDER BY memory_id').all() as {
      memory_id: string;
    }[];
    const expected = [...ids.filter((id) => !gone.has(id)), orphan].map(String).sort();
    expect(kept.map((row) => row.memory_id)).toEqual(expected);
  });
}
