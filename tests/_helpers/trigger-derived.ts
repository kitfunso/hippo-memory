import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { arr, both, int, map, oneOf, pick, str, type Gen } from './property.js';
import type { Row, Seeder } from './schema-fill.js';
import { attempt, type SqlParam } from './schema-stores.js';
import { derived, given, seeded, updateOf, type TriggerModel } from './trigger-model.js';

type TextOp =
  | { readonly op: 'insert'; readonly content: string; readonly tags: string }
  | { readonly op: 'content' | 'tags' | 'both'; readonly at: number; readonly text: string }
  | { readonly op: 'other' | 'same' | 'delete'; readonly at: number };

const text = str('abcxyz ', 3, 10);
const at = int(0, 3);
const OPS = new Map<string, Gen<TextOp>>([
  ['insert', map(both(text, text), ([content, tags]): TextOp => ({ op: 'insert', content, tags: `["${tags}"]` }))],
  ['content', map(both(at, text), ([i, value]): TextOp => ({ op: 'content', at: i, text: value }))],
  ['tags', map(both(at, text), ([i, value]): TextOp => ({ op: 'tags', at: i, text: `["${value}"]` }))],
  ['both', map(both(at, text), ([i, value]): TextOp => ({ op: 'both', at: i, text: value }))],
  ['other', map(at, (i): TextOp => ({ op: 'other', at: i }))],
  ['same', map(at, (i): TextOp => ({ op: 'same', at: i }))],
  ['delete', map(at, (i): TextOp => ({ op: 'delete', at: i }))],
]);

const MIXES = new Map([
  ['insert', ['insert']],
  ['update', ['insert', 'content', 'tags', 'both', 'other', 'same']],
  ['delete', ['insert', 'delete']],
]);

function indexMatches(db: DatabaseSyncLike): string | null {
  return attempt(db, `INSERT INTO memories_trigram(memories_trigram, rank) VALUES ('integrity-check', 1)`);
}

function found(db: DatabaseSyncLike, row: Row, column: string): number {
  const value = String(row.get(column));
  const probe = `"${value.slice(0, 3).replaceAll('"', '""')}"`;
  // SAFETY: the SELECT names one count column, n.
  return (
    db
      .prepare(`SELECT count(*) AS n FROM memories_trigram WHERE memories_trigram MATCH ? AND rowid = ?`)
      .get(`${column}: ${probe}`, row.get('rowid') ?? null) as { n: number }
  ).n;
}

function rowidOf(db: DatabaseSyncLike, id: SqlParam): number {
  // SAFETY: the SELECT names one INTEGER column, rowid.
  return (db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id) as { rowid: number }).rowid;
}

function applyText(db: DatabaseSyncLike, seeder: Seeder, live: Map<string, SqlParam>[], step: TextOp): void {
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
    row.set('rowid', rowidOf(db, row.get('id')!));
    live.push(row);
    return;
  }
  const row = live[step.at % Math.max(live.length, 1)];
  if (row === undefined) return;
  if (step.op === 'delete') {
    expect(attempt(db, 'DELETE FROM memories WHERE id = ?', [row.get('id')!])).toBeNull();
    live.splice(live.indexOf(row), 1);
    return;
  }
  const set = new Map<string, SqlParam>();
  if (step.op === 'content' || step.op === 'both') set.set('content', step.text);
  if (step.op === 'tags') set.set('tags_json', step.text);
  if (step.op === 'both') set.set('tags_json', `["${step.text}"]`);
  if (step.op === 'other') set.set('strength', 0.25);
  if (step.op === 'same') set.set('content', row.get('content')!);
  expect(updateOf(db, 'memories', row, set)).toBeNull();
  for (const [column, value] of set) row.set(column, value);
}

export function trigramIndex(mix: 'insert' | 'update' | 'delete'): TriggerModel {
  const ops = MIXES.get(mix)!.map((name) => OPS.get(name)!);
  const steps = map(both(OPS.get('insert')!, arr(oneOf(ops), 1, 6)), ([first, rest]) => [first, ...rest]);
  return derived(steps, (db, sequence) => {
    const live: Map<string, SqlParam>[] = [];
    const seeder = seeded(db);
    for (const step of sequence) {
      applyText(db, seeder, live, step);
      expect({ step, index: indexMatches(db) }).toEqual({ step, index: null });
      for (const row of live) {
        expect({ step, content: found(db, row, 'content') }).toEqual({ step, content: 1 });
        expect({ step, tags: found(db, row, 'tags_json') }).toEqual({ step, tags: 1 });
      }
    }
  });
}

const HASHES = [null, 7] as const;
const WRITTEN = ['unset', 'old', null, 9] as const;

export function duplicateHashStale(): TriggerModel {
  const gen = both(both(pick(HASHES), pick([false, true])), pick(WRITTEN));
  return derived(gen, (db, [[old, changed], written]) => {
    const memory = seeded(db).row('memories', given([['duplicate_hash', old]]));
    const set = new Map<string, SqlParam>([['content', changed ? 'a changed text' : memory.get('content')!]]);
    const value = written === 'unset' || written === 'old' ? old : written;
    if (written !== 'unset') set.set('duplicate_hash', value);
    expect(updateOf(db, 'memories', memory, set)).toBeNull();
    // SAFETY: the SELECT names one INTEGER column, duplicate_hash.
    const after = db.prepare('SELECT duplicate_hash FROM memories WHERE id = ?').get(memory.get('id')!) as {
      duplicate_hash: number | null;
    };
    const cleared = changed && old !== null && value === old;
    expect({ old, changed, written, after: after.duplicate_hash }).toEqual({
      old,
      changed,
      written,
      after: cleared ? null : value,
    });
  });
}

export function vectorsFollowDelete(): TriggerModel {
  return derived(arr(pick([0, 1, 2]), 0, 3), (db, chosen) => {
    const seeder = seeded(db);
    const ids = [0, 1, 2].map(() => seeder.row('memories').get('id')!);
    for (const id of [...ids, 'no-such-memory']) seeder.row('memory_vectors', given([['memory_id', id]]));
    const gone = new Set(chosen.map((i) => ids[i]!));
    for (const id of gone) expect(attempt(db, 'DELETE FROM memories WHERE id = ?', [id])).toBeNull();
    // SAFETY: the SELECT names one TEXT column, memory_id.
    const kept = db.prepare('SELECT memory_id FROM memory_vectors ORDER BY memory_id').all() as {
      memory_id: string;
    }[];
    const expected = [...ids.filter((id) => !gone.has(id)), 'no-such-memory'].map(String).sort();
    expect(kept.map((row) => row.memory_id)).toEqual(expected);
  });
}
