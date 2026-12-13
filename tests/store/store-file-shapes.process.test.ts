// A malformed legacy mirror or a non-string package.json script must read as empty, never break the open.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { packageScriptsAt } from '../../src/domain/learn/churn-git.js';
import { onHandle } from '../../src/store/sqlite/runtime/handles.js';
import { makeStore, openStoreAt } from '../_helpers/make-root.js';
import { processGit } from '../../src/infra/git-runner.js';
import { arr, both, forAll, int, just, map, oneOf, pick, str } from '../_helpers/property.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-shapes-')));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('legacy index.json and stats.json shapes', () => {
  it.each(['null', '[]', '"text"', '7'])('opens a store whose index.json holds %s, twice', (body) => {
    const { root } = makeStore('shapes', { init: false });
    const legacy = createMemory('the build runs nightly');
    fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
    fs.writeFileSync(path.join(root, 'episodic', `${legacy.id}.md`), serializeEntry(legacy), 'utf8');
    fs.writeFileSync(path.join(root, 'index.json'), body, 'utf8');
    fs.writeFileSync(path.join(root, 'stats.json'), body, 'utf8');
    // SAFETY: COUNT(*) always returns one row with the aliased integer column n.
    const memoryCount = (): number =>
      onHandle(root, (db) => (db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n, openStoreAt);
    expect(memoryCount()).toBe(1);
    expect(memoryCount()).toBe(1);
    expect(fs.readFileSync(path.join(root, 'index.json'), 'utf8')).toBe(body);
  });
});

type LegacyScalar = null | number | string | boolean;
type LegacyJson = LegacyScalar | LegacyScalar[] | { [key: string]: LegacyScalar };
const SCALARS = oneOf<LegacyScalar>([just(null), int(-3, 3), str('ab1', 0, 3), pick([true, false])]);
const LEGACY_KEYS = ['entries', 'last_retrieval_ids', 'last_trace_id', 'total_remembered', 'consolidation_runs'];
const LEGACY_BODIES = map(
  oneOf<LegacyJson>([
    SCALARS,
    arr(SCALARS, 0, 3),
    map(arr(both(pick(LEGACY_KEYS), SCALARS), 0, 3), Object.fromEntries),
  ]),
  (value) => JSON.stringify(value),
);

describe('legacy index.json and stats.json of any JSON shape', () => {
  it('open a store that is not built yet, twice, with its one legacy memory and the files left as written', async () => {
    let made = 0;
    await forAll(0x0804, 15, both(LEGACY_BODIES, LEGACY_BODIES), ([index, stats]) => {
      const { root } = makeStore(`shapes-${made++}`, { init: false });
      const legacy = createMemory('the build runs nightly');
      fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
      fs.writeFileSync(path.join(root, 'episodic', `${legacy.id}.md`), serializeEntry(legacy), 'utf8');
      fs.writeFileSync(path.join(root, 'index.json'), index, 'utf8');
      fs.writeFileSync(path.join(root, 'stats.json'), stats, 'utf8');
      // SAFETY: COUNT(*) always returns one row with the aliased integer column n.
      const count = (): { n: number } =>
        onHandle(root, (db) => db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }, openStoreAt);
      expect([count(), count()]).toEqual([{ n: 1 }, { n: 1 }]);
      expect(fs.readFileSync(path.join(root, 'index.json'), 'utf8')).toBe(index);
    });
  });
});

describe('packageScriptsAt', () => {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = (pkg: string): string => {
    fs.writeFileSync(path.join(dir, 'package.json'), pkg, 'utf8');
    git('add', 'package.json');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
    return git('rev-parse', 'HEAD').trim();
  };

  it('returns the scripts when every value is a string', () => {
    git('init', '-q');
    expect(packageScriptsAt({ root: dir, git: processGit }, commit('{"scripts":{"a":"b"}}'))).toEqual({ a: 'b' });
  });

  it.each(['{"scripts":"build"}', '{"scripts":["x"]}', '{"scripts":{"a":1}}', '{"scripts":null}'])(
    'reads %s as no scripts',
    (pkg) => {
      git('init', '-q');
      expect(packageScriptsAt({ root: dir, git: processGit }, commit(pkg))).toEqual({});
    },
  );
});
