// A retired note tells what replaced it, when, by whom and why, as a person reads it from the command line.
import { beforeEach, expect, it, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs, runCliOut } from '../_helpers/run-cli-as.js';
import { onHandle } from '../_helpers/test-session.js';

const OLD = 'the nightly export writes parquet files to the alder bucket';
const INVALIDATED = 'invalidate: it was marked out of date (words typed with --reason are not kept)';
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

interface Retired {
  readonly old: string;
  /** What stands for the old text; a joined note's own text is not on record. */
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
      const replacedBy = `${idAfter(out, '→')} (recall hides this memory)`;
      return { old, text: OLD, replacedBy, why: 'supersede: a newer version took its place' };
    },
  ],
  [
    'invalidate',
    async () => {
      const old = note(OLD);
      await hippo('invalidate', 'parquet files');
      return { old, text: OLD, replacedBy: 'no memory was named', why: INVALIDATED };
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
    "sleep's join of a duplicate",
    async () => {
      const pair = [note(OLD), note(OLD)];
      await hippo('sleep', '--no-learn', '--no-share');
      const held = new Set(loadAllEntries(root, 'default').map((row) => row.id));
      const kept = pair.filter((id) => held.has(id));
      expect(kept).toHaveLength(1);
      const old = pair.find((id) => !held.has(id))!;
      const text = 'Text:             not recorded';
      return { old, text, replacedBy: kept[0]!, why: 'sleep removed it as a duplicate' };
    },
  ],
];

it.each(WAYS)('inspect shows the day, actor, replacement and reason after %s', async (_way, retire) => {
  const { old, text, replacedBy, why } = await retire();

  const shown = await hippo('inspect', old);

  expect({
    text: shown.includes(text),
    date: DAY.test(shown),
    actor: shown.includes('Retired by:       cli\n'),
    replacement: shown.includes(`Replaced by:      ${replacedBy}\n`),
    whys: whys(shown),
  }).toEqual({ text: true, date: true, actor: true, replacement: true, whys: [why] });
});

it('inspect says that an invalidation retired a note, and no store keeps the words of its reason', async () => {
  const old = note(OLD);
  await hippo('invalidate', '--id', old, '--reason', 'Anouk Verhaeghe left in March');

  expect(whys(await hippo('inspect', old))).toEqual([INVALIDATED]);
  // forget --person does not clean the audit log, so a typed name must never get there.
  const held = `SELECT count(*) AS n FROM audit_log WHERE instr(metadata_json, 'Verhaeghe') > 0`;
  expect(onHandle(root, (db) => db.prepare(held).get())).toEqual({ n: 0 });
});

it('a store from before the change says not recorded for what it never stored, and keeps the rest', async () => {
  const dropped = note(OLD);
  await hippo('invalidate', '--id', dropped);
  const plain = note('the release branch is cut on friday');
  await hippo('decide', 'cut the release branch on monday', '--context', 'fridays break', '--supersedes', plain);
  const superseded = note('cache entries live for one hour');
  await hippo('supersede', superseded, 'cache entries live for one day');
  const first = idAfter(await hippo('decide', 'use kafka for the event log'), 'memory:');
  await hippo('decide', 'use nats for the event log', '--context', 'less to run', '--supersedes', first);
  audit(`UPDATE audit_log SET metadata_json = json_remove(metadata_json, '$.retired') WHERE op = 'remember'`);

  for (const id of [dropped, plain]) {
    const shown = await hippo('inspect', id);
    expect(shown).toContain('Retired on:       not recorded');
    expect(shown).toContain('Retired by:       not recorded');
    expect(whys(shown)).toEqual(['not recorded']);
  }
  const link = await hippo('inspect', superseded);
  expect(link).toMatch(DAY);
  expect(whys(link)).toEqual(['supersede: a newer version took its place']);
  const decision = await hippo('inspect', first);
  expect(decision).toMatch(DAY);
  expect(whys(decision)).toEqual(['a new decision took its place: less to run']);
});

it('a second invalidation adds no act, and a later replacement does', async () => {
  const old = note(OLD);
  await hippo('invalidate', '--id', old);
  await hippo('invalidate', '--id', old);
  expect(whys(await hippo('inspect', old))).toEqual([INVALIDATED]);

  await hippo('decide', 'the nightly export writes csv files', '--supersedes', old);
  expect(whys(await hippo('inspect', old))).toEqual([INVALIDATED, 'a new decision took its place']);
});

it("another project's retired note in the global store shows its own link and no other fact", async () => {
  const shared = makeStore('retired-note-global');
  vi.stubEnv('HIPPO_HOME', shared.root);
  const theirs = note(OLD, { originProject: 'github.com/birch/reports' }, shared.root);
  const linked = note('cache entries live for one hour', { originProject: 'github.com/birch/reports' }, shared.root);
  const ours = note('deploys run from the release branch', { originProject: '' }, shared.root);
  const there = (...args: string[]) => runCliOut(args, { cwd: shared.base });
  for (const id of [theirs, ours]) await there('invalidate', '--id', id);
  const next = idAfter(await there('supersede', linked, 'cache entries live for one day'), '→');

  const hidden = await hippo('inspect', theirs);
  expect(hidden).toContain(`Memory: ${theirs}`);
  expect(hidden).not.toMatch(/Retired|Replaced by:|Why:/);
  const link = await hippo('inspect', linked);
  expect(link).toContain(`Replaced by:      ${next} (recall hides this memory)`);
  expect(link).not.toMatch(/Retired|Why:/);
  // The same command tells the facts of a note that belongs to every project.
  expect(whys(await hippo('inspect', ours))).toEqual([INVALIDATED]);
});

it("another tenant's retired note is not found, and none of its facts print", async () => {
  vi.stubEnv('HIPPO_TENANT', 'birch');
  const theirs = note(OLD, { tenantId: 'birch' });
  await hippo('invalidate', '--id', theirs);
  vi.stubEnv('HIPPO_TENANT', undefined);

  const got = await runCliAs(['inspect', theirs], { cwd: base });

  expect(got.status).toBe(1);
  expect(got.stderr).toContain(`Memory not found: ${theirs}`);
  expect(got.stdout).not.toMatch(/Retired|Why:/);
});
