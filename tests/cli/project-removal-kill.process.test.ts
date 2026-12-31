/** `hippo projects remove` as its own process: a kill leaves each store before or after, never half. */
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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
import { onHandle } from '../_helpers/test-session.js';
import { childEnv } from '../_helpers/with-fake-home.js';

const { writeEntry } = sessionPerTest();

const NOTES = 150;
const KILLS = 20;
const AT_ONCE = 4;
const REMOVE = ['projects', 'remove', 'alder', '--apply'];
function importIn(place: Place): string[] {
  const dir = join(place.stores[1], 'removed');
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
  expect(files).toHaveLength(1);
  return ['import', '--file', join(dir, files[0]!)];
}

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

describe('hippo projects remove, killed', () => {
  it(`leaves no half state: ${KILLS} kills in a removal`, async () => {
    const start = newPlace();
    seed(start, NOTES);
    const before = contents(start);
    const gone = copyOf(start, 'gone');
    run(gone, REMOVE);
    const wholes = start.stores.map((root, i) => [rowsOf(root), rowsOf(gone.stores[i]!)]);
    const [from, args] = [start, REMOVE];
    let took = run(copyOf(from, 'timed'), args);

    let inTime = 0;
    for (let k = 0; k < KILLS; k += AT_ONCE) {
      const batch = Array.from({ length: AT_ONCE }, (_, i) => k + i);
      const places = batch.map((n) => copyOf(from, `kill-${n}`));
      // From the end of the start-up to just past the end of a run by itself.
      const moments = batch.map((n) => took * (0.4 + (0.8 * n) / KILLS));
      const kills = places.map((place, i) => killAt(place, args, () => sleep<void>(moments[i])));
      const ends = await Promise.all(kills);
      inTime += ends.filter((end) => end === null).length;
      took = fastest(took, ends);
      for (const place of places) {
        place.stores.forEach((root, i) => expect(wholes[i]).toContain(rowsOf(root)));
        if (rowsOf(place.stores[1]) !== wholes[1]![0]) {
          if (rowsOf(place.stores[0]) === wholes[0]![0]) run(place, REMOVE);
          run(place, importIn(place));
        }
        expect(contents(place)).toEqual(before);
      }
    }
    expect(inTime).toBeGreaterThan(KILLS / 2);
  });

  it(`shows no rejected text: ${KILLS} kills in an import`, async () => {
    const start = newPlace();
    seed(start, NOTES);
    const text = 'alder line 7 about crate 49';
    // The file belongs to the store of one folder, so each place removes and rejects by itself.
    const places = Array.from({ length: AT_ONCE }, (_, i) => copyOf(start, `import-${i}`));
    for (const place of places) {
      run(place, REMOVE);
      run(place, ['reject', '--value', text, '--reason', 'wrong']);
      cpSync(place.cwd, `${place.cwd}-saved`, { recursive: true });
    }
    const reset = async ({ cwd }: Place) => {
      // Windows can hold the folder for a moment after the kill, and rmSync does not try again for that.
      await rm(cwd, { recursive: true, maxRetries: 10, retryDelay: 100 });
      cpSync(`${cwd}-saved`, cwd, { recursive: true });
      for (const root of placeAt(cwd).stores) chmodSync(root, 0o700);
    };
    const counts = ({ stores }: Place) => stores.map((root) => storeTables(root).memories!.length);
    const shown = ({ stores }: Place) => stores.some((root) => rowsOf(root).includes(text));
    let took = run(places[0]!, importIn(places[0]!));
    const whole = [NOTES - 1, NOTES - 1];

    let inTime = 0;
    for (let k = 0; k < KILLS; k += AT_ONCE) {
      await Promise.all(places.map(reset));
      const moments = places.map((_, i) => took * (0.4 + (0.8 * (k + i)) / KILLS));
      const kills = places.map((place, i) => killAt(place, importIn(place), () => sleep<void>(moments[i])));
      const ends = await Promise.all(kills);
      inTime += ends.filter((end) => end === null).length;
      took = fastest(took, ends);
      expect(places.map(shown)).toEqual(places.map(() => false));
      for (const place of places) run(place, importIn(place));
      expect(places.map(shown)).toEqual(places.map(() => false));
      expect(places.map(counts)).toEqual(places.map(() => whole));
    }
    expect(inTime).toBeGreaterThan(KILLS / 2);
  });

  it('finishes a stopped removal with one file that puts both stores back', async () => {
    const place = newPlace();
    seed(place, 3);
    const before = contents(place);
    const [local, shared] = place.stores;
    const [here, there] = place.stores.map(rowsOf);
    // Holds the project store's transaction open until the copies have gone.
    onHandle(local, (db) =>
      db.exec(`CREATE TRIGGER slow BEFORE INSERT ON audit_log WHEN NEW.op = 'project_remove' BEGIN
        SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM ${Array.from({ length: 7 }, (_, i) => `pragma_function_list AS f${i}`).join(', ')} LIMIT 40000000));
      END`),
    );
    const copiesMoved = async () => {
      while (rowsOf(shared) === there) await sleep(20);
    };
    expect(await killAt(place, REMOVE, copiesMoved)).toBeNull();
    expect(rowsOf(local)).toBe(here);
    onHandle(local, (db) => db.exec('DROP TRIGGER slow'));
    const done = hippoRun(REMOVE, place);
    expect(done.status).toBe(0);
    expect(done.stdout).toContain('The removed notes are in ');
    expect(done.stdout).toContain('The file holds their text until you delete it.');
    const file = /To put them back: hippo import --file "([^"]+)"/.exec(done.stdout)?.[1];
    expect(file).toBeTruthy();
    run(place, ['import', '--file', file!]);
    expect(contents(place)).toEqual(before);
  });
});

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
