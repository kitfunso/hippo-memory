import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';
import {
  ASSERTION,
  FLIP_VALUE,
  MODULES,
  OWNER_FILE,
  OWNER_TEST,
  REPLAY,
  dropFixtures,
  fixture,
  ledgerText,
  replay,
} from '../_helpers/replay-fixture.js';

const OWNER_LINE = OWNER_TEST.split(/\r?\n/)[4] ?? '';

const EDIT_OWNER = `diff --git a/${OWNER_FILE} b/${OWNER_FILE}
--- a/${OWNER_FILE}
+++ b/${OWNER_FILE}
@@ -5 +5 @@
-${OWNER_LINE}
+${OWNER_LINE.replace("'good'", "'bad'")}
`;

const MODE_ONLY = `diff --git a/src/value.txt b/src/value.txt
old mode 100644
new mode 100755
`;

const EXECUTABLE_OWNER_TEST = `import { statSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(statSync(new URL('../../src/value.txt', import.meta.url)).mode & 0o111).toBe(0);
});
`;

const NO_MATCH = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-nothing like the file
+bad
`;

const TOUCH_OTHER = `diff --git a/src/other.txt b/src/other.txt
--- a/src/other.txt
+++ b/src/other.txt
@@ -1 +1 @@
-a
+b
`;

const FLIP_AND_ADD = `${FLIP_VALUE}diff --git a/src/new.txt b/src/new.txt
new file mode 100644
--- /dev/null
+++ b/src/new.txt
@@ -0,0 +1 @@
+new
`;

const FITS_AFTER_A_FLIP = FLIP_VALUE.replace('-good\n+bad', '-bad\n+worse');

const beside = (other: string): string => `${OWNER_TEST}\n${other}\n`;

const MIDDLE_AFTER_EACH_THROWS = beside(`import { afterEach, describe } from 'vitest';
import { readFileSync as read } from 'node:fs';

describe('three teardowns', () => {
  afterEach(() => {});
  afterEach(() => {
    if (read(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') throw new Error('middle teardown broke');
  });
  afterEach(() => {});

  it('passes beside it', () => {});
});`);

const TEARDOWN = {
  'vitest.config.mjs': "export default { test: { globalSetup: ['tests/property/teardown.mjs'] } };\n",
  'tests/property/teardown.mjs': `import { readFileSync } from 'node:fs';

export default function setup() {
  return () => {
    if (readFileSync('src/value.txt', 'utf8').trim() !== 'good') throw new Error('global teardown broke');
  };
}
`,
};

const TIMEOUT_300 = { 'vitest.config.mjs': 'export default { test: { testTimeout: 300 } };\n' };

const ABORT_AWARE = `import { readFileSync } from 'node:fs';
import { it } from 'vitest';

it('${ASSERTION}', async ({ signal }) => {
  if (readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() === 'good') return;
  await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
});
`;

const SETUP_BREAKS_ON_RESTORE = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { beforeEach, expect, it } from 'vitest';

const ranOnce = new URL('../../ran-once', import.meta.url);

beforeEach(() => {
  if (existsSync(ranOnce)) throw new Error('setup ran twice');
  writeFileSync(ranOnce, '');
});

it('${ASSERTION}', () => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const LEAVES_A_PROCESS = `import { spawn } from 'node:child_process';
${OWNER_TEST}
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { cwd: process.cwd(), detached: true, stdio: 'ignore' }).unref();
`;

afterEach(dropFixtures);

describe('a replay verdict', () => {
  it.each([
    [
      'a body that rejects with the timeout error of vitest',
      ABORT_AWARE,
      TIMEOUT_300,
      'timed out in',
      'after vitest aborted the test',
    ],
    ['a global teardown that throws', OWNER_TEST, TEARDOWN, undefined, 'global teardown broke'],
    [
      'an afterEach of a sibling that throws',
      MIDDLE_AFTER_EACH_THROWS,
      {},
      undefined,
      'afterEach hook of "passes beside it" failed',
    ],
    ['a beforeEach that throws in the restore run', SETUP_BREAKS_ON_RESTORE, {}, undefined, 'setup ran twice'],
  ])('never counts %s as proof', (_what, ownerTest, extra, failure, detail) => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest, extra, failure });
    const { status, report } = replay(root, '--json');
    expect(status).toBe(2);
    expect(report.results[0]).toMatchObject({ verdict: 'unproven', reason: expect.stringContaining(detail) });
  });

  it('marks a row stuck when the plant leaves the pinned test green', () => {
    const root = fixture({ patch: TOUCH_OTHER, files: ['src/other.txt'] });
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(1);
    expect(result?.verdict).toBe('stuck');
    expect(result?.plant?.result).toBe('PASS');
    expect(result?.restore).toBeNull();
    expect(JSON.parse(ledgerText(root)).rows[0]).toMatchObject({ state: 'stuck' });
  });

  // Only Windows refuses to delete a folder that a process still uses.
  it.runIf(process.platform === 'win32')('keeps the verdict when a process still holds its temp copy', () => {
    const root = fixture({ patch: TOUCH_OTHER, files: ['src/other.txt'], ownerTest: LEAVES_A_PROCESS });
    expect(replay(root, '--json').report.results[0]?.verdict).toBe('stuck');
  });

  it('reports a pinned test that fails without the pinned text as another failure, never as proof', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], failure: 'to be null' });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'unpinned' });
    expect(result?.plant?.detail).toContain("expected 'bad' to be 'good'");
  });

  it('refuses a patch that edits the owner test, so a plant cannot prove a row with no defect in the product', () => {
    const root = fixture({ patch: EDIT_OWNER, files: [OWNER_FILE] });
    const before = ledgerText(root);
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'patch' });
    expect(result?.plant?.detail).toContain('a plant may not change');
    expect(ledgerText(root)).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('counts a patch that only changes a file mode as applied', () => {
    const root = fixture({
      patch: MODE_ONLY,
      files: ['src/value.txt'],
      ownerTest: EXECUTABLE_OWNER_TEST,
      failure: 'to be +0',
    });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.plant?.result).toBe('FAIL');
  });
});

const markProved = (root: string, ids: readonly string[] = ['D-9001']): void => {
  const file = join(root, 'tests/property/defect-ledger.json');
  const ledger: Ledger = JSON.parse(readFileSync(file, 'utf8'));
  const rowOf = (id: string): DefectRow => ({
    id,
    behaviour: 'the value is not good',
    sources: ['abc1234'],
    state: 'proved',
    test: OWNER_FILE,
    plant: 'tests/property/plants/D-9001.patch',
  });
  writeFileSync(file, formatJson({ ...ledger, rows: ids.map(rowOf) }));
};

const replayAll = (root: string, ...flags: string[]) =>
  spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', MODULES, ...flags], { encoding: 'utf8' });

describe('replay --shard', () => {
  it('replays the rows of its own part and no other', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    markProved(root);
    const [first, second] = ['1/2', '2/2'].map((shard) => replayAll(root, '--proved', '--shard', shard));
    expect([first?.status, first?.stdout]).toEqual([0, expect.stringMatching(/^ledger +D-9001 +proved$/m)]);
    expect([second?.status, second?.stdout]).toEqual([2, expect.stringContaining('no plant to replay')]);
  });

  it.each([
    ['a part past the last', ['--proved', '--shard', '3/2'], '--shard takes a part'],
    ['part zero', ['--proved', '--shard', '0/2'], '--shard takes a part'],
    ['a part with no total', ['--proved', '--shard', '2'], '--shard takes a part'],
    ['a list that is not the proved one', ['--shard', '1/2'], '--shard splits the list of proved plants'],
    ['an id beside it', ['--proved', '--shard', '1/2', 'D-9001'], '--shard splits the list of proved plants'],
  ])('refuses %s', (_, flags, message) => {
    const done = replayAll(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] }), ...flags);
    expect([done.status, done.stderr]).toEqual([2, expect.stringContaining(message)]);
  });
});

describe('replay --check-patches', () => {
  it('fails a patch that the tree no longer fits, with its name, the git apply error and a Fix line', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    markProved(root);
    writeFileSync(join(root, 'src/value.txt'), 'better\n');
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('PATCH ERROR tests/property/plants/D-9001.patch');
    expect(done.stderr).toContain('git apply --check failed');
    expect(done.stderr).toContain('patch does not apply');
    expect(done.stderr).toMatch(
      /^Fix: refresh tests\/property\/plants\/D-9001\.patch .*node scripts\/defects\/replay\.mjs D-9001/m,
    );
    expect(done.stderr).toContain('1 of 1 proved plant patches do not apply');
  });

  it('tries each patch on the clean files, never on top of the patch before it', () => {
    const files = ['src/value.txt'];
    const root = fixture({ patch: FLIP_AND_ADD, files: [...files, 'src/new.txt'] });
    markProved(root, ['D-9001', 'D-9002', 'D-9003']);
    const index = join(root, 'tests/property/plants/index.json');
    const [plant]: PlantEntry[] = JSON.parse(readFileSync(index, 'utf8'));
    const late = { ...plant, id: 'D-9003', patch: 'tests/property/plants/D-9003.patch', files };
    writeFileSync(index, JSON.stringify([plant, { ...plant, id: 'D-9002' }, late]));
    writeFileSync(join(root, late.patch), FITS_AFTER_A_FLIP);
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(1);
    expect(done.stderr.match(/^PATCH ERROR .*$/gm)).toEqual([`PATCH ERROR ${late.patch}`]);
    expect(done.stderr).toContain('1 of 3 proved plant patches do not apply');
  });

  it('leaves a row that is not proved alone, and fails when no row is proved, so it never passes on zero', () => {
    const root = fixture({ patch: NO_MATCH, files: ['src/value.txt'] });
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(2);
    expect(done.stderr).toContain('no proved plant to check');
  });
});
