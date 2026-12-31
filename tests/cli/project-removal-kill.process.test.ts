/** `hippo projects remove` as its own process: a kill leaves each store before or after, never half. */
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { storeContents, storeTables } from '../_helpers/store-contents.js';
import { initTestStore } from '../_helpers/store-template.js';
import { holdStoreWriteLock, releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { childEnv } from '../_helpers/with-fake-home.js';

const { writeEntry } = sessionPerTest();

const NOTES = 150;
const KILLS = 24;
const AT_ONCE = 4;
const REMOVE = ['projects', 'remove', 'alder', '--apply'];
const UNDO = ['projects', 'remove', 'alder', '--undo', '--apply'];
// Over the 1,000 rows that one page of a read holds.
const MANY = 1016;

interface Place {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stores: readonly [local: string, shared: string];
}

function placeAt(cwd: string): Place {
  const shared = join(cwd, 'home', '.hippo');
  const HOME = join(cwd, 'home');
  const env = {
    HOME,
    USERPROFILE: HOME,
    HIPPO_HOME: shared,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    HIPPO_SKIP_SCHEDULE: '1',
  };
  return { cwd, env, stores: [join(cwd, '.hippo'), shared] };
}

function newPlace(): Place {
  const place = placeAt(realpathSync(makeRoot('project-removal-kill', { init: false })));
  mkdirSync(join(place.cwd, 'home'));
  for (const root of place.stores) initTestStore(root);
  return place;
}

/** Notes of alder here, each with the copy that hippo shared to the global store. */
function seed({ stores: [local, shared] }: Place, notes: number): void {
  for (let i = 0; i < notes; i++) {
    const mine = { ...createMemory(`alder line ${i} about crate ${i * 7}`), originProject: 'alder' };
    const { content, created } = mine;
    writeEntry(local, mine);
    writeEntry(shared, { ...createMemory(content, { source: 'shared:alder' }), created, originProject: null });
  }
}

const contents = ({ stores }: Place) => stores.map(storeContents);
const rowsOf = (root: string) => JSON.stringify(storeTables(root));

/** Undoes what a stopped command left; no file left is an answer too. */
function undoRest(place: Place): void {
  const { status, stderr } = hippoRun(UNDO, place);
  if (status !== 0) expect(stderr).toMatch(/No removal of alder|no record of that removal/);
}

/** Both stores, after the command that writes the note files a killed command left due. */
function settled(place: Place) {
  for (const flags of [[], ['--global']]) run(place, ['projects', 'list', ...flags]);
  return contents(place);
}

function run({ cwd, env }: Place, args: readonly string[]): number {
  const started = performance.now();
  const done = hippoRun(args, { cwd, env });
  expect([done.status, done.stderr]).toEqual([0, '']);
  return performance.now() - started;
}

function copyOf(place: Place, name: string): Place {
  const cwd = `${place.cwd}-${name}`;
  cpSync(place.cwd, cwd, { recursive: true });
  const copy = placeAt(cwd);
  // cpSync opens the folders to every user, and hippo warns of that.
  for (const root of copy.stores) chmodSync(root, 0o700);
  return copy;
}

/** Starts the command and kills it once `moment` comes; the time it took when it ended before that, else null. */
async function killAt({ cwd, env }: Place, args: readonly string[], moment: () => Promise<void>) {
  const started = performance.now();
  const child = spawn(process.execPath, [HIPPO_BIN, ...args], { cwd, env: childEnv(env), stdio: 'ignore' });
  const ended = new Promise<number | null>((resolve) => {
    child.on('exit', (_code, signal) => resolve(signal === 'SIGKILL' ? null : performance.now() - started));
  });
  await moment();
  child.kill('SIGKILL');
  return ended;
}

// The first timed run can be a slow one: a run that ended before its kill gives the next kills a better time.
const fastest = (took: number, ends: ReadonlyArray<number | null>) => Math.min(took, ...ends.filter((e) => e !== null));

/** Kills `args` at many moments, each on a fresh copy of `from`, and hands each copy to `after`. */
async function killedAtEachMoment(from: Place, name: string, args: readonly string[], after: (place: Place) => void) {
  let took = run(copyOf(from, `${name}-timed`), args);
  let inTime = 0;
  for (let k = 0; k < KILLS; k += AT_ONCE) {
    const batch = Array.from({ length: AT_ONCE }, (_, i) => k + i);
    const places = batch.map((n) => copyOf(from, `${name}-${n}`));
    // From the end of the start-up to just past the end of a run by itself.
    const moments = batch.map((n) => took * (0.4 + (0.8 * n) / KILLS));
    const kills = places.map((place, i) => killAt(place, args, () => sleep<void>(moments[i])));
    const ends = await Promise.all(kills);
    inTime += ends.filter((end) => end === null).length;
    took = fastest(took, ends);
    places.forEach(after);
  }
  expect(inTime).toBeGreaterThan(KILLS / 2);
}

describe('hippo projects remove, killed', () => {
  it(`leaves no half state: ${KILLS} kills in a removal, then ${KILLS} in an undo`, async () => {
    const start = newPlace();
    seed(start, NOTES);
    const before = settled(start);
    const gone = copyOf(start, 'gone');
    run(gone, REMOVE);
    settled(gone);
    const wholes = start.stores.map((root, i) => [rowsOf(root), rowsOf(gone.stores[i]!)]);
    const either = (place: Place) => place.stores.forEach((root, i) => expect(wholes[i]).toContain(rowsOf(root)));

    await killedAtEachMoment(start, 'removal', REMOVE, (place) => {
      either(place);
      undoRest(place);
      expect(settled(place)).toEqual(before);
    });

    // An undo file names its store by path, so each copy removes by itself.
    const removed = (place: Place) => {
      run(place, REMOVE);
      return place;
    };
    let took = run(removed(copyOf(start, 'undo-timed')), UNDO);
    let inTime = 0;
    for (let k = 0; k < KILLS; k += AT_ONCE) {
      const places = Array.from({ length: AT_ONCE }, (_, i) => removed(copyOf(start, `undo-${k + i}`)));
      const moments = places.map((_, i) => took * (0.4 + (0.8 * (k + i)) / KILLS));
      const kills = places.map((place, i) => killAt(place, UNDO, () => sleep<void>(moments[i])));
      const ends = await Promise.all(kills);
      inTime += ends.filter((end) => end === null).length;
      took = fastest(took, ends);
      for (const place of places) {
        undoRest(place);
        expect(settled(place)).toEqual(before);
      }
    }
    expect(inTime).toBeGreaterThan(KILLS / 2);
  }, 240_000);
});

it(`removes and brings back ${MANY} notes`, () => {
  const place = newPlace();
  seed(place, MANY);
  const before = settled(place);
  run(place, REMOVE);
  expect(place.stores.map((root) => storeTables(root).memories)).toEqual([[], []]);
  run(place, UNDO);
  expect(settled(place)).toEqual(before);
}, 120_000);

it('keeps the undo files while a store is busy, and a second run ends the work', async () => {
  const place = newPlace();
  seed(place, 1);
  const before = settled(place);
  run(place, REMOVE);
  const holder = await holdStoreWriteLock(join(place.stores[1], 'hippo.db'));
  const busy = hippoRun(UNDO, place);
  expect([busy.status, busy.stderr]).toEqual([1, expect.stringContaining('busy')]);
  await releaseStoreWriteLock(holder);
  run(place, UNDO);
  expect(settled(place)).toEqual(before);
}, 60_000);

it('waits for a store that another process writes to, for a look too', async () => {
  const place = newPlace();
  seed(place, 1);
  const holder = await holdStoreWriteLock(join(place.stores[0], 'hippo.db'), 1000);
  run(place, REMOVE.slice(0, 3));
  await releaseStoreWriteLock(holder);
});

it("says that notes from an agent's own files come back at the next sync, as they do", () => {
  const place = newPlace();
  const notes = join(place.env.HOME!, '.qwen', 'projects', place.cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, 'print.md'), '# Print\n\nThe alder printer sits on floor three.\n');
  const hippo = (...args: string[]) => hippoRun(args, place).stdout;
  const texts = () =>
    place.stores.flatMap((root) => storeTables(root).memories!).filter((row) => row.includes('printer sits'));
  hippo('import', '--agents');
  expect(texts()).toHaveLength(1);
  const { origin } = JSON.parse(hippo('projects', 'list', '--json')).projects[0];
  const says = "1 note came from an agent's own files: the next sync brings it back while the files hold it.";
  expect(hippo('projects', 'remove', origin)).toContain(says);
  expect(hippo('projects', 'remove', origin, '--apply')).toContain(says);
  expect(texts()).toHaveLength(0);
  hippo('import', '--agents');
  expect(texts()).toHaveLength(1);
});
