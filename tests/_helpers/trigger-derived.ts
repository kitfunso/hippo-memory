import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { cachedStatement } from '../../src/db/statement-cache.js';
import { arr, both, forAll, int, map, oneOf, str, type Gen } from './property.js';
import { insertSql, layoutOf, Seeder, whereKey, type Row } from './schema-fill.js';
import { attempt, rolledBack, type SqlParam } from './schema-stores.js';
import { derived, given, product, updateOf, type TriggerModel, type Write } from './trigger-model.js';

type TextOp =
  | { readonly op: 'insert'; readonly content: string; readonly tags: string }
  | { readonly op: 'content' | 'tags' | 'both'; readonly at: number; readonly text: string }
  | { readonly op: 'other' | 'same' | 'delete'; readonly at: number };

type Mix = 'insert' | 'update' | 'delete';
type Column = 'content' | 'tags_json';

const MIXES = new Map<Mix, readonly TextOp['op'][]>([
  ['insert', ['insert']],
  ['update', ['insert', 'content', 'tags', 'both', 'other', 'same']],
  ['delete', ['insert', 'delete']],
]);

const TEXTS = ['abc', 'bc a'] as const;
const SPOTS = [0, 1] as const;
const DEPTH = 3;

function opsOf(name: TextOp['op'], liveCount: number): TextOp[] {
  if (name === 'insert') {
    return product(TEXTS, TEXTS).map(([content, tags]): TextOp => ({ op: name, content, tags: `["${tags}"]` }));
  }
  const spots = SPOTS.slice(0, liveCount <= 1 ? 1 : SPOTS.length);
  if (name === 'content' || name === 'both') {
    return product(spots, TEXTS).map(([at, text]): TextOp => ({ op: name, at, text }));
  }
  if (name === 'tags') {
    return product(spots, TEXTS).map(([at, text]): TextOp => ({ op: name, at, text: `["${text}"]` }));
  }
  return spots.map((at): TextOp => ({ op: name, at }));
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
type Probe = readonly [Column, string];

interface Path {
  readonly steps: readonly TextOp[];
  readonly live: Live;
  readonly fixture: Live;
}

const INTEGRITY_SQL = `INSERT INTO main.memories_trigram(memories_trigram, rank) VALUES ('integrity-check', 1)`;

function runCached(db: DatabaseSyncLike, sql: string, values: readonly SqlParam[] = []): Write {
  try {
    return { error: null, landed: (cachedStatement(db, sql).run(...values).changes ?? 0) === 1 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), landed: false };
  }
}

function holds(db: DatabaseSyncLike, key: Row, values: Row): boolean {
  const where = whereKey(layoutOf(db, 'memories'), key);
  const named = [...values.keys()].map((name) => ` AND "${name}" IS ?`).join('');
  // SAFETY: the SELECT names one count column, n.
  const found = cachedStatement(db, `SELECT count(*) AS n FROM main.memories WHERE ${where.sql}${named}`).get(
    ...where.values,
    ...values.values(),
  ) as { n: number };
  return found.n === 1;
}

function checkWrite(
  db: DatabaseSyncLike,
  steps: readonly TextOp[],
  sql: string,
  values: readonly SqlParam[],
  readBack: () => boolean,
): void {
  const ran = runCached(db, sql, values);
  const write = { error: ran.error, landed: ran.error === null && ran.landed && readBack() };
  if (write.error !== null || !write.landed) {
    expect({ steps, write }).toEqual({ steps, write: { error: null, landed: true } });
  }
}

function rowidOf(db: DatabaseSyncLike, id: SqlParam): number {
  // SAFETY: the SELECT names one INTEGER column, rowid.
  return (cachedStatement(db, 'SELECT rowid FROM main.memories WHERE id = ?').get(id) as { rowid: number }).rowid;
}

function matched(db: DatabaseSyncLike, column: Column, probe: string): number[] {
  // SAFETY: the SELECT names one INTEGER column, rowid.
  const rows = cachedStatement(db, 'SELECT rowid FROM main.memories_trigram WHERE memories_trigram MATCH ?').all(
    `${column}: "${probe.replaceAll('"', '""')}"`,
  ) as { rowid: number }[];
  return rows.map((row) => row.rowid).sort((a, b) => a - b);
}

function holding(fixture: Live, live: Live, column: Column, probe: string): number[] {
  const needle = probe.toLowerCase();
  const out: number[] = [];
  for (const group of [fixture, live]) {
    for (const row of group) {
      if (String(row.get(column)).toLowerCase().includes(needle)) out.push(Number(row.get('rowid')));
    }
  }
  return out.sort((a, b) => a - b);
}

function checkIndex(db: DatabaseSyncLike, path: Path, gone: readonly Probe[]): void {
  const { steps } = path;
  const { error: integrity } = runCached(db, INTEGRITY_SQL);
  if (integrity !== null) expect({ steps, integrity }).toEqual({ steps, integrity: null });
  const seen = new Set<string>();
  for (const [column, probe] of [...gone, ...path.live.flatMap(rowProbes)]) {
    const key = `${column}\0${probe}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = matched(db, column, probe);
    const expected = holding(path.fixture, path.live, column, probe);
    if (found.length !== expected.length || found.some((rowid, index) => rowid !== expected[index])) {
      expect({ steps, column, probe, found }).toEqual({ steps, column, probe, found: expected });
    }
  }
}

const probeOf = (row: Row, column: Column): Probe => [column, String(row.get(column)).slice(0, 3)];
const rowProbes = (row: Row): Probe[] => [probeOf(row, 'content'), probeOf(row, 'tags_json')];

function applyText(db: DatabaseSyncLike, seeder: Seeder, path: Path, step: TextOp): Path {
  const steps = [...path.steps, step];
  if (step.op === 'insert') {
    const layout = layoutOf(db, 'memories');
    const row = seeder.values(
      'memories',
      given([
        ['content', step.content],
        ['tags_json', step.tags],
      ]),
    );
    checkWrite(
      db,
      steps,
      insertSql(layout),
      layout.columns.map((c) => row.get(c.name) ?? null),
      () => holds(db, row, row),
    );
    row.set('rowid', rowidOf(db, row.get('id')!));
    const next: Path = { steps, live: [...path.live, row], fixture: path.fixture };
    checkIndex(db, next, []);
    return next;
  }
  const index = step.at % Math.max(path.live.length, 1);
  const row = path.live[index];
  if (row === undefined) return { steps, live: path.live, fixture: path.fixture };
  const oldProbes = rowProbes(row);
  if (step.op === 'delete') {
    checkWrite(db, steps, 'DELETE FROM main.memories WHERE id = ?', [row.get('id')!], () => true);
    const next: Path = { steps, live: path.live.filter((_, kept) => kept !== index), fixture: path.fixture };
    checkIndex(db, next, oldProbes);
    return next;
  }
  const set = new Map<string, SqlParam>();
  if (step.op === 'content' || step.op === 'both') set.set('content', step.text);
  if (step.op === 'tags') set.set('tags_json', step.text);
  if (step.op === 'both') set.set('tags_json', `["${step.text}"]`);
  if (step.op === 'other') set.set('strength', 0.25);
  if (step.op === 'same') set.set('content', row.get('content')!);
  const where = whereKey(layoutOf(db, 'memories'), row);
  const names = [...set.keys()].map((name) => `"${name}" = ?`).join(', ');
  checkWrite(
    db,
    steps,
    `UPDATE main."memories" SET ${names} WHERE ${where.sql}`,
    [...set.values(), ...where.values],
    () => holds(db, row, set),
  );
  const updated = new Map(row);
  for (const [column, value] of set) updated.set(column, value);
  const next: Path = { steps, live: path.live.map((kept, i) => (i === index ? updated : kept)), fixture: path.fixture };
  checkIndex(db, next, oldProbes);
  return next;
}

function existing(db: DatabaseSyncLike): Live {
  // SAFETY: the SELECT names three columns: rowid, content and tags_json.
  const rows = db.prepare('SELECT rowid, content, tags_json FROM main.memories').all() as {
    rowid: number;
    content: string;
    tags_json: string;
  }[];
  return rows.map((row) => new Map<string, SqlParam>(Object.entries(row)));
}

function explore(db: DatabaseSyncLike, seeder: Seeder, path: Path, mix: readonly TextOp['op'][]): number {
  if (path.steps.length === DEPTH) return 0;
  const steps = path.steps.length === 0 ? opsOf('insert', 0) : mix.flatMap((name) => opsOf(name, path.live.length));
  const sp = `text_${path.steps.length}`;
  let visited = 0;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    for (const step of steps) {
      try {
        const next = applyText(db, seeder, path, step);
        visited += 1 + explore(db, seeder, next, mix);
      } finally {
        db.exec(`ROLLBACK TO ${sp}`);
      }
    }
  } finally {
    db.exec(`RELEASE ${sp}`);
  }
  return visited;
}

function runSample(db: DatabaseSyncLike, start: Path, sequence: readonly TextOp[]): void {
  const seeder = new Seeder(db);
  let path = start;
  for (const step of sequence) path = applyText(db, seeder, path, step);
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
      await forAll(SAMPLE_SEED, SAMPLE_RUNS, drawn, (sequence) => rolledBack(db, () => runSample(db, start, sequence)));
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
