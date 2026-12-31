// A retired note tells what replaced it, when, by whom and why, as a person reads it from the command line.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { forgetPerson, undoForget } from '../../src/api/memories/forget-person.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { readUndoFile } from '../../src/host/undo-file.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs, runCliOut } from '../_helpers/run-cli-as.js';
import { onHandle } from '../_helpers/test-session.js';

const OLD = 'the nightly export writes parquet files to the alder bucket';
const DAY = /^Retired on: +\d{4}-\d{2}-\d{2} \(\d{2}:\d{2}:\d{2} UTC\)$/m;

let base = '';
let root = '';

beforeEach(() => {
  ({ base, root } = makeStore('retired-note'));
  vi.stubEnv('HIPPO_HOME', makeRoot('retired-note-no-global', { init: false }));
  vi.stubEnv('HIPPO_TENANT', undefined);
  vi.stubEnv('HIPPO_SESSION_ID', undefined);
});

const hippo = (...args: string[]) => runCliOut(args, { cwd: base });

function note(content: string, fields: Partial<MemoryEntry> = {}, into = root): string {
  const row = { ...createMemory(content), ...fields };
  writeEntry(into, row);
  return row.id;
}

// A decision's memory is semantic, so its id starts with `sem_`.
const idAfter = (out: string, label: string): string => new RegExp(`${label} ((?:mem|sem)_\\w+)`).exec(out)![1]!;

const whys = (out: string): string[] => [...out.matchAll(/^Why: +(.+)$/gm)].map((match) => match[1]!);

const audit = (sql: string) => onHandle(root, (db) => db.prepare(sql).run());

const DROP_NOTES = `UPDATE audit_log SET metadata_json = json_remove(metadata_json, '$.retired') WHERE op = 'remember'`;

/** Two notes of one text, and the sleep that joins them; `gone` is the one sleep removed. */
async function sleepJoin(): Promise<{ gone: string; kept: string }> {
  const pair = [note(OLD), note(OLD)];
  await hippo('sleep', '--no-learn', '--no-share');
  const held = new Set(loadAllEntries(root, 'default').map((row) => row.id));
  const kept = pair.filter((id) => held.has(id));
  expect(kept).toHaveLength(1);
  return { gone: pair.find((id) => !held.has(id))!, kept: kept[0]! };
}

interface Retired {
  readonly old: string;
  readonly text: string;
  readonly replacedBy: string;
  readonly why: string;
}

const WAYS: ReadonlyArray<readonly [string, () => Promise<Retired>]> = [
  [
    'supersede',
    async () => {
      const old = note(OLD);
      const out = await hippo('supersede', old, 'the nightly export writes csv files to the alder bucket');
      return { old, text: OLD, replacedBy: idAfter(out, '→'), why: 'supersede: a newer version took its place' };
    },
  ],
  [
    'invalidate with a reason',
    async () => {
      const old = note(OLD);
      await hippo('invalidate', 'parquet files', '--reason', 'Birch moved to rollup');
      return { old, text: OLD, replacedBy: 'no memory was named', why: 'invalidate: Birch moved to rollup' };
    },
  ],
  [
    'a decision that replaces a note',
    async () => {
      const old = note(OLD);
      const next = 'the nightly export writes csv files';
      const out = await hippo('decide', next, '--context', 'spreadsheets read csv', '--supersedes', old);
      const why = 'a new decision took its place: spreadsheets read csv';
      return { old, text: OLD, replacedBy: idAfter(out, 'memory:'), why };
    },
  ],
  [
    'a decision that replaces a decision',
    async () => {
      const old = idAfter(await hippo('decide', 'use kafka for the event log'), 'memory:');
      const next = 'use nats for the event log';
      const out = await hippo('decide', next, '--context', 'less to run', '--supersedes', old);
      const why = 'a new decision took its place: less to run';
      return { old, text: 'use kafka for the event log', replacedBy: idAfter(out, 'memory:'), why };
    },
  ],
  [
    'a supersede of the note it was read out of',
    async () => {
      const text = 'the export bucket is alder';
      const source = note(OLD);
      const old = note(text, { confidence: 'inferred', tags: ['extracted'], extractedFrom: source });
      await hippo('supersede', source, 'the nightly export writes csv files to the alder bucket');
      const why = 'the note it was read out of was replaced';
      return { old, text, replacedBy: 'no memory was named', why };
    },
  ],
  [
    "sleep's join of a duplicate",
    async () => {
      const { gone, kept } = await sleepJoin();
      return { old: gone, text: OLD, replacedBy: kept, why: 'the same text was saved twice' };
    },
  ],
];

it.each(WAYS)('inspect shows the text, day, replacement and reason after %s', async (_way, retire) => {
  const { old, text, replacedBy, why } = await retire();

  const shown = await hippo('inspect', old);

  expect({
    text: shown.includes(text),
    date: DAY.test(shown),
    replacement: shown.includes(`Replaced by:      ${replacedBy}`),
    reason: shown.includes(`Why:              ${why}`),
    actor: shown.includes('Retired by:       cli'),
  }).toEqual({ text: true, date: true, replacement: true, reason: true, actor: true });
});

it('inspect says why an invalidation retired a note, in the words that were typed', async () => {
  const old = note(OLD);
  await hippo('invalidate', '--id', old, '--reason', 'Birch moved to rollup');

  expect(whys(await hippo('inspect', old))).toEqual(['invalidate: Birch moved to rollup']);
});

it('a note that an undo brings back, without its reason, does not say that none was given', async () => {
  const old = note('Anouk Verhaeghe runs the nightly export');
  await hippo('invalidate', '--id', old, '--reason', 'Birch moved to rollup');
  const undoPath = join(root, 'undo', 'run', '1.json');
  const query = { names: ['Anouk Verhaeghe'], ids: [] };
  await forgetPerson(apiCtx(root), query, { undoPath, importSpool: () => Promise.resolve(0) });
  await undoForget(apiCtx(root), readUndoFile(undoPath));

  expect(whys(await hippo('inspect', old))).toEqual(['invalidate: no reason is on record']);
});

it('forget --person takes the name out of a typed reason on a note that stays, and counts it first', async () => {
  const signs = idAfter(await hippo('decide', 'Anouk Verhaeghe signs off each release'), 'memory:');
  const friday = note('the release branch is cut on friday');
  const kept = note('the standup is at nine');
  for (const id of [signs, friday, kept]) {
    await hippo('invalidate', '--id', id, '--reason', 'Anouk Verhaeghe left in March');
  }
  const query = { names: ['Anouk Verhaeghe'], ids: [], keep: [kept] };
  const look = await runCliAs(['forget', '--person', 'Anouk Verhaeghe', '--keep', kept], { cwd: base });
  expect(look.stdout).toContain('2 reasons of retired notes');

  const undoPath = join(root, 'undo', 'run', '1.json');
  await forgetPerson(apiCtx(root), query, { undoPath, importSpool: () => Promise.resolve(0) });

  for (const id of [signs, friday]) {
    expect(whys(await hippo('inspect', id))).toEqual(['invalidate: [removed] left in March']);
  }
  expect(whys(await hippo('inspect', kept))).toEqual(['invalidate: Anouk Verhaeghe left in March']);
});

it('a typed reason of a note that goes leaves with it: not listed as staying, and no blank one after an undo', async () => {
  const gone = note('Anouk Verhaeghe runs the nightly export');
  await hippo('invalidate', '--id', gone, '--reason', 'Anouk Verhaeghe left in March');
  const look = await runCliAs(['forget', '--person', 'Anouk Verhaeghe'], { cwd: base });
  expect(look.stdout).toContain('This name is in 1 place.');
  expect(look.stdout).not.toContain('reason of a retired note');

  const undoPath = join(root, 'undo', 'run', '1.json');
  const query = { names: ['Anouk Verhaeghe'], ids: [] };
  const done = await forgetPerson(apiCtx(root), query, { undoPath, importSpool: () => Promise.resolve(0) });
  expect(done.changed).not.toHaveProperty('audit_log');
  await undoForget(apiCtx(root), readUndoFile(undoPath));

  expect(whys(await hippo('inspect', gone))).toEqual(['invalidate: no reason is on record']);
});

it('forget --person finds a name that stands in a typed reason and nowhere else', async () => {
  const friday = note('the release branch is cut on friday');
  await hippo('invalidate', '--id', friday, '--reason', 'Anouk Verhaeghe said mondays work better');
  const undoPath = join(root, 'undo', 'run', '1.json');
  const query = { names: ['Anouk Verhaeghe'], ids: [] };
  const done = await forgetPerson(apiCtx(root), query, { undoPath, importSpool: () => Promise.resolve(0) });

  expect(done.changed).toEqual({ audit_log: 1 });
  const files = ['hippo.db', 'hippo.db-wal'].map((file) => join(root, file)).filter((file) => existsSync(file));
  expect(files.filter((file) => readFileSync(file).includes('Verhaeghe'))).toEqual([]);
  expect(whys(await hippo('inspect', friday))).toEqual(['invalidate: [removed] said mondays work better']);
});

it('a store from before the change says not recorded for what it never stored, and keeps the rest', async () => {
  const dropped = note(OLD);
  await hippo('invalidate', '--id', dropped, '--reason', 'Birch moved to rollup');
  const plain = note('the release branch is cut on friday');
  await hippo('decide', 'cut the release branch on monday', '--context', 'fridays break', '--supersedes', plain);
  const superseded = note('cache entries live for one hour');
  await hippo('supersede', superseded, 'cache entries live for one day');
  const first = idAfter(await hippo('decide', 'use kafka for the event log'), 'memory:');
  await hippo('decide', 'use nats for the event log', '--context', 'less to run', '--supersedes', first);
  audit(DROP_NOTES);

  for (const id of [dropped, plain]) {
    const shown = await hippo('inspect', id);
    expect(shown).toContain('Retired on:       not recorded');
    expect(shown).toContain('Retired by:       not recorded');
    expect(shown).toContain('Why:              not recorded');
  }
  const link = await hippo('inspect', superseded);
  expect(link).toMatch(DAY);
  expect(whys(link)).toEqual(['supersede: a newer version took its place']);
  const decision = await hippo('inspect', first);
  expect(decision).toMatch(DAY);
  expect(whys(decision)).toEqual(['a new decision took its place: less to run']);

  const { gone, kept } = await sleepJoin();
  audit(`UPDATE audit_log SET metadata_json = replace(metadata_json, 'same text as', 'duplicate of')`);
  const joined = await hippo('inspect', gone);
  expect(joined).toContain(`Replaced by:      ${kept}`);
  expect(joined).toContain('Why:              sleep removed it as a duplicate');
  expect(joined).toContain('Text:             not recorded');
});

it('a note retired twice shows each act, and an act with no record stands first', async () => {
  const old = note(OLD);
  await hippo('invalidate', '--id', old, '--reason', 'Birch moved to rollup');
  await hippo('invalidate', '--id', old, '--reason', 'Birch dropped the export');
  const second = 'invalidate: Birch dropped the export';

  expect(whys(await hippo('inspect', old))).toEqual(['invalidate: Birch moved to rollup', second]);

  audit(`${DROP_NOTES} AND id = (SELECT min(id) FROM audit_log WHERE instr(metadata_json, '"retired"') > 0)`);
  expect(whys(await hippo('inspect', old))).toEqual(['not recorded', second]);
});

it("another project's retired note in the global store shows no fact of its retirement", async () => {
  const shared = makeStore('retired-note-global');
  vi.stubEnv('HIPPO_HOME', shared.root);
  const theirs = note(OLD, { originProject: 'github.com/birch/reports' }, shared.root);
  const ours = note('deploys run from the release branch', { originProject: '' }, shared.root);
  for (const id of [theirs, ours]) {
    await runCliOut(['invalidate', '--id', id, '--reason', 'Birch moved to rollup'], { cwd: shared.base });
  }

  const hidden = await hippo('inspect', theirs);
  expect(hidden).toContain(`Memory: ${theirs}`);
  expect(hidden).not.toMatch(/Retired|Birch moved/);
  // The same command tells the facts of a note that belongs to every project.
  expect(await hippo('inspect', ours)).toContain('Why:              invalidate: Birch moved to rollup');
  const explained = await hippo('explain', 'deploys release branch');
  expect(explained).toContain('why:       invalidate: Birch moved to rollup');
});

it("another project's superseded note in the global store shows no replacement", async () => {
  const shared = makeStore('retired-note-global');
  vi.stubEnv('HIPPO_HOME', shared.root);
  const theirs = note(OLD, { originProject: 'github.com/birch/reports' }, shared.root);
  const newer = 'the nightly export writes csv files to the alder bucket';
  await runCliOut(['supersede', theirs, newer], { cwd: shared.base });

  const shown = await hippo('inspect', theirs);

  expect(shown).toContain(`Memory: ${theirs}`);
  expect(shown).not.toMatch(/Replaced by:|Retired|Why:/);
});

it("another tenant's retired note is not found, and none of its facts print", async () => {
  vi.stubEnv('HIPPO_TENANT', 'birch');
  const theirs = note(OLD, { tenantId: 'birch' });
  await hippo('invalidate', '--id', theirs, '--reason', 'Birch moved to rollup');
  vi.stubEnv('HIPPO_TENANT', undefined);

  const got = await runCliAs(['inspect', theirs], { cwd: base });

  expect(got.status).toBe(1);
  expect(got.stderr).toContain(`Memory not found: ${theirs}`);
  expect(got.stdout).not.toMatch(/Retired|Birch moved/);
});

it('explain shows how a listed note was retired, and recall stays as it was', async () => {
  const old = note(OLD);
  const out = await hippo('supersede', old, 'the nightly export writes csv files to the alder bucket');
  const next = idAfter(out, '→');
  const query = ['nightly export files alder bucket', '--include-superseded'];

  // SAFETY: `explain --json` prints an object with its rows in `results`.
  const explained = JSON.parse(await hippo('explain', ...query, '--json')) as {
    results: { id: string; retired?: object[] }[];
  };
  expect(explained.results.find((row) => row.id === old)?.retired).toEqual([
    { at: expect.any(String), by: 'cli', why: 'supersede: a newer version took its place', replacedBy: next },
  ]);
  expect(explained.results.find((row) => row.id === next)).not.toHaveProperty('retired');
  expect(await hippo('explain', ...query)).toContain(`by cli; replaced by: ${next}`);

  const recalled = await hippo('recall', ...query, '--json');
  expect(recalled).toContain(old);
  expect(recalled).not.toContain('"retired"');
});
