import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';
import {
  ASSERTION,
  FLIP_VALUE,
  MODULES,
  OWNER_FILE,
  OWNER_TEST,
  PIN_TEXT,
  PINNED_SKIPPED,
  REPLAY,
  ROOT,
  dropFixtures,
  fixture,
  ledgerText,
  ownerBeside,
  ownerWith,
  replay,
  replayWith,
  scratchDir,
} from '../_helpers/replay-fixture.js';

const HOOK_OWNER_TEST = `import { readFileSync } from 'node:fs';
import { beforeEach, expect, it } from 'vitest';

const value = () => readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim();

beforeEach(() => {
  if (value() !== 'good') throw new Error('setup refused the value');
});

it('${ASSERTION}', () => {
  expect(value()).toBe('good');
});
`;

const OTHER_SKIPPED = ownerBeside(`it.skip('runs only on another platform', () => {
  expect(true).toBe(false);
});

it.skipIf(true)('runs only as root', () => {
  expect(true).toBe(false);
});`);

const OTHER_FAILS = ownerBeside(`it('fails on its own', () => {
  expect('other').toBe('fine');
});`);

const OWNER_LINE = OWNER_TEST.split(/\r?\n/)[4] ?? '';

const EDIT_OWNER = `diff --git a/${OWNER_FILE} b/${OWNER_FILE}
--- a/${OWNER_FILE}
+++ b/${OWNER_FILE}
@@ -5 +5 @@
-${OWNER_LINE}
+${OWNER_LINE.replace("'good'", "'bad'")}
`;

const HIDDEN_TEST_EDIT = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1 +1 @@',
  '-good',
  '+bad',
  String.raw`diff --git "a/tests/\303\274n\303\257.test.ts" "b/tests/\303\274n\303\257.test.ts"`,
  String.raw`--- "a/tests/\303\274n\303\257.test.ts"`,
  String.raw`+++ "b/tests/\303\274n\303\257.test.ts"`,
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '',
].join('\n');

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

const SAME_VALUE = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-good
+good
`;

const NO_MATCH = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-nothing like the file
+bad
`;

const HOOK_RETHROWS = `import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';

let caught: unknown;

afterEach(() => {
  if (caught) throw caught;
});

it('${ASSERTION}', () => {
  try {
    expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
  } catch (error) {
    caught = error;
  }
});
`;

const FIXTURE_THROWS = `import { readFileSync } from 'node:fs';
import { expect, it as base } from 'vitest';

const it = base.extend({
  value: async ({}, use) => {
    const value = readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim();
    if (value !== 'good') throw new Error(${PIN_TEXT});
    await use(value);
  },
});

it('${ASSERTION}', ({ value }) => {
  expect(value).toBe('good');
});
`;

const SIDE_BY_SIDE = `import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe.concurrent('side by side', () => {
  it('${ASSERTION}', async () => {
    await pause(100);
    expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
  });

  it('starts after it and ends before it', async () => {
    await pause(20);
  });
});
`;

const NAMES_ITS_CONTEXT = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', (ctx) => {
  expect(ctx.task.name).toBe('${ASSERTION}');
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const TAKES_A_FIXTURE = `import { readFileSync } from 'node:fs';
import { expect, it as base } from 'vitest';

const it = base.extend({
  value: async ({}, use) => {
    await use(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim());
  },
});

it('${ASSERTION}', ({ value }) => {
  expect(value).toBe('good');
});
`;

const UNUSED_SIGNAL_FIXTURE = `import { readFileSync } from 'node:fs';
import { expect, it as base } from 'vitest';

const it = base.extend({
  signal: async ({}, use) => {
    throw new Error('the unused signal fixture ran');
  },
});

it('${ASSERTION}', () => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const REST_ARGUMENTS = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', (...args) => {
  expect(args[0].task.name).toBe('${ASSERTION}');
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const TYPED_THIS = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', function (this: unknown) {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const readsOuter = (names: string[]): string => `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

${names.map((name) => `const ${name} = 'outer ${name}';`).join('\n')}

it('${ASSERTION}', () => {
  expect([${names.join(', ')}]).toEqual([${names.map((name) => `'outer ${name}'`).join(', ')}]);
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const DROP_CARRIAGE_RETURN = `diff --git a/src/blob.bin b/src/blob.bin
index 48109d54b1a2b86bcaeae0f4fe2ea9db23ed8cbe..cc5a2e41fb0b9ed98022db4a231049e1a1ea80e4 100644
GIT binary patch
literal 7
OcmZQzOwZ3x;Q{~!>jAX@

literal 8
PcmZQzOwZ3x;pGAV2e1Lc

`;

const READS_A_CARRIAGE_RETURN = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  const blob = readFileSync(new URL('../../src/blob.bin', import.meta.url), 'latin1');
  expect(blob.endsWith('\\r\\n') ? 'good' : 'bad').toBe('good');
});
`;

const HANGS_UNDER_PLANT = `import { readFileSync } from 'node:fs';
import { it } from 'vitest';

it('${ASSERTION}', async () => {
  if (readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') await new Promise(() => {});
});
`;

const SHORT_TIMEOUT_CONFIG = 'export default { test: { testTimeout: 500 } };\n';

const TOUCH_OTHER = `diff --git a/src/other.txt b/src/other.txt
--- a/src/other.txt
+++ b/src/other.txt
@@ -1 +1 @@
-a
+b
`;

afterEach(dropFixtures);

const neverProvedOnPlant = (root: string): void => {
  const before = ledgerText(root);
  const { status, report } = replay(root, '--json', '--write');
  const [result] = report.results;
  expect(status).toBe(2);
  expect(result?.verdict).toBe('unproven');
  expect(result?.clean.result).toBe('PASS');
  expect(result?.plant?.result).toBe('SETUP');
  expect(result?.reason).toContain('plant: ');
  expect(result?.restore).toBeNull();
  expect(ledgerText(root)).toBe(before);
};

describe('a replay verdict', () => {
  it('reports a patch that does not apply as a patch error, never as FAIL, and leaves the ledger alone', () => {
    const root = fixture({ patch: NO_MATCH, files: ['src/value.txt'] });
    const before = ledgerText(root);
    const done = replay(root, '--write');
    expect(done.status).toBe(2);
    const phaseLines = done.stdout.split('\n').filter((line) => /^(clean|plant|restore)\s/.test(line));
    expect(phaseLines.map((line) => line.split(/\s{2,}/).at(-1))).toEqual(['PASS', 'PATCH ERROR']);
    expect(done.stdout).toMatch(/^ledger\s+D-9001\s+unproven$/m);
    expect(ledgerText(root)).toBe(before);
  });

  it('reports a failed build as a build error and runs no test on it', () => {
    const root = fixture({
      patch: FLIP_VALUE,
      files: ['src/value.txt'],
      build: 'dist',
      scripts: { build: 'node -e "process.exit(3)"' },
    });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'build' });
    expect(result?.reason).toContain('clean: BUILD ERROR');
    expect(result?.plant).toBeNull();
  });

  it('proves a row when the plant fails the pinned test and the restore passes, and writes it', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.reason).toBeNull();
    expect(result?.clean.result).toBe('PASS');
    expect(result?.plant?.result).toBe('FAIL');
    expect(result?.restore?.result).toBe('PASS');
    const row = JSON.parse(ledgerText(root)).rows[0];
    expect(row).toMatchObject({ state: 'proved', plant: 'tests/property/plants/D-9001.patch' });
  });

  it('proves a row when the owner file skips other tests up front, as a platform skip does', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: OTHER_SKIPPED });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect([result?.clean.result, result?.plant?.result, result?.restore?.result]).toEqual(['PASS', 'FAIL', 'PASS']);
  });

  it('reports a skipped pinned test as unproven and runs no plant', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: PINNED_SKIPPED });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.clean.detail).toContain(`test "${ASSERTION}"`);
    expect(result?.plant).toBeNull();
  });

  it('leaves a row unproven when another test in the owner file fails on the clean tree, and runs no plant', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: OTHER_FAILS });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.clean.result).toBe('FAIL');
    expect(result?.reason).toContain('clean: FAIL');
    expect(result?.plant).toBeNull();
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

  it.each([
    ['a beforeEach with other text', ownerWith(['beforeEach'], "beforeEach(() => refuse('refused the value'));")],
    ['a beforeEach', ownerWith(['beforeEach'], `beforeEach(() => refuse(${PIN_TEXT}));`)],
    ['an afterEach', ownerWith(['afterEach'], `afterEach(() => refuse(${PIN_TEXT}));`)],
    ['a beforeEach cleanup', ownerWith(['beforeEach'], `beforeEach(() => () => refuse(${PIN_TEXT}));`)],
    [
      'an aroundEach',
      ownerWith(['aroundEach'], `aroundEach(async (runTest) => {\n  await runTest();\n  refuse(${PIN_TEXT});\n});`),
    ],
    [
      'an onTestFinished callback written in the body',
      ownerWith(['onTestFinished'], '', `onTestFinished(() => refuse(${PIN_TEXT}));\n  expect(value()).not.toBe('');`),
    ],
    ['a fixture of the pinned test', FIXTURE_THROWS],
  ])('never counts a failure that %s throws under the plant as proof', (_source, ownerTest) => {
    neverProvedOnPlant(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }));
  });

  it('never counts a timeout of the pinned test as proof, even when its message holds the pinned text', () => {
    const extra = { 'vitest.config.mjs': SHORT_TIMEOUT_CONFIG };
    const ownerTest = HANGS_UNDER_PLANT;
    neverProvedOnPlant(
      fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest, failure: 'timed out in', extra }),
    );
  });

  it('proves a row whose owner also logs the pinned title, since only it and test calls register a test', () => {
    const ownerTest = ownerBeside(`console.log('${ASSERTION}');`);
    const { status, report } = replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json');
    expect(status).toBe(0);
    expect(report.results[0]?.verdict).toBe('proved');
  });

  it('never counts a failure that an afterEach rethrows after the body caught it as proof', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: HOOK_RETHROWS });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.plant?.result).toBe('SETUP');
    expect(result?.plant?.detail).toContain('afterEach');
  });

  it.each([
    ['runs beside another test at the same time', SIDE_BY_SIDE],
    ['names its context', NAMES_ITS_CONTEXT],
    ['takes a fixture', TAKES_A_FIXTURE],
    ['requests no fixture beside an unused signal fixture', UNUSED_SIGNAL_FIXTURE],
    ['gathers its arguments in a rest parameter', REST_ARGUMENTS],
    ['types its this parameter', TYPED_THIS],
    ['reads outer names the replay once gave its context', readsOuter(['__replayTask', '__replaySignal'])],
    ['reads an outer name the replay gives its wrapper', readsOuter(['__replayWrap'])],
  ])('proves a row whose pinned test %s, since the body log reads the id from its own context', (_how, ownerTest) => {
    const { status, report } = replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json');
    expect(report.results[0]?.reason ?? null).toBeNull();
    expect(report.results[0]?.verdict).toBe('proved');
    expect(status).toBe(0);
  });

  it('proves a row when the pinned text comes from a helper the body of the pinned test calls', () => {
    const ownerTest = ownerWith([], '', `refuse(${PIN_TEXT});`);
    const { status, report } = replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json');
    expect(status).toBe(0);
    expect(report.results[0]?.verdict).toBe('proved');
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

  it('fails a patch that applies and changes no file', () => {
    const root = fixture({ patch: SAME_VALUE, files: ['src/value.txt'] });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'patch' });
    expect(result?.plant?.detail).toContain('changed no file');
  });

  it('proves a row whose binary plant only drops a carriage return, since a binary file compares byte for byte', () => {
    const root = fixture({
      patch: DROP_CARRIAGE_RETURN,
      files: ['src/blob.bin'],
      ownerTest: READS_A_CARRIAGE_RETURN,
      extra: { 'src/blob.bin': '\u0000\u0001good\r\n' },
    });
    const { status, report } = replay(root, '--json');
    expect(report.results[0]?.reason ?? null).toBeNull();
    expect(report.results[0]?.verdict).toBe('proved');
    expect(status).toBe(0);
  });

  it.each([
    ['a blank', (entry: PlantEntry) => ({ ...entry, failure: '  ' })],
    [
      'a missing',
      (entry: PlantEntry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'failure')),
    ],
    ['a non-text', (entry: PlantEntry) => ({ ...entry, failure: 5 })],
  ])('refuses %s failure pin before it replays, so no error can count as the defect', (_name, rawEntry) => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: HOOK_OWNER_TEST, rawEntry });
    const before = ledgerText(root);
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect(result?.clean.detail).toContain('failure must be text that is not blank');
    expect(result?.plant).toBeNull();
    expect(ledgerText(root)).toBe(before);
  });

  it('reads every path git will apply, so a quoted test path hidden beside a listed file is refused', () => {
    const root = fixture({ patch: HIDDEN_TEST_EDIT, files: ['src/value.txt'] });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'patch' });
    expect(result?.plant?.detail).toContain('tests/ünï.test.ts');
    expect(result?.plant?.detail).toContain('a plant may not change');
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

  it('still applies the plant when the temp folder sits inside another git checkout', () => {
    const outer = scratchDir('replay-outer-');
    spawnSync('git', ['init', '--quiet'], { cwd: outer });
    const scratch = join(outer, 'tmp');
    mkdirSync(scratch);
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], inside: scratch });
    const done = replayWith(root, { TMPDIR: scratch, TEMP: scratch, TMP: scratch }, '--json');
    const [result] = done.report.results;
    expect(done.status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.plant?.result).toBe('FAIL');
  });

  it('names each ledger row it has no plant for when it replays the whole ledger', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const file = join(root, 'tests/property/defect-ledger.json');
    const ledger: Ledger = JSON.parse(readFileSync(file, 'utf8'));
    const listed: DefectRow = {
      id: 'D-9002',
      behaviour: 'the other value is not good',
      sources: ['abc1234'],
      state: 'listed',
    };
    writeFileSync(file, formatJson({ ...ledger, rows: [...ledger.rows, listed] }));
    const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', MODULES], {
      encoding: 'utf8',
    });
    expect(done.status).toBe(0);
    expect(done.stdout.split(/\r?\n/)).toEqual(
      expect.arrayContaining(['D-9002   listed, no plant to replay', '1 of 2 ledger rows proved']),
    );
  });

  it('runs from a tree with no install of its own when --node-modules names one, and loads TypeScript from it', () => {
    const copy = scratchDir('replay-scripts-');
    for (const dir of ['defects', 'lib']) {
      cpSync(join(ROOT, 'scripts', dir), join(copy, 'scripts', dir), { recursive: true });
    }
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const script = join(copy, 'scripts', 'defects', 'replay.mjs');
    const done = spawnSync(process.execPath, [script, '--root', root, '--node-modules', MODULES, '--json', 'D-9001'], {
      encoding: 'utf8',
    });
    expect(done.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(done.status).toBe(0);
    expect(JSON.parse(done.stdout).results[0]?.verdict).toBe('proved');
  });
});

const markProved = (root: string): void => {
  const file = join(root, 'tests/property/defect-ledger.json');
  const ledger: Ledger = JSON.parse(readFileSync(file, 'utf8'));
  const row: DefectRow = {
    id: 'D-9001',
    behaviour: 'the value is not good',
    sources: ['abc1234'],
    state: 'proved',
    test: OWNER_FILE,
    plant: 'tests/property/plants/D-9001.patch',
  };
  writeFileSync(file, formatJson({ ...ledger, rows: [row] }));
};

const replayAll = (root: string, ...flags: string[]) =>
  spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', MODULES, ...flags], { encoding: 'utf8' });

describe('replay --check-patches', () => {
  it('passes when each proved plant patch applies to the tree, and says how many it checked', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    markProved(root);
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(0);
    expect(done.stdout).toContain('all 1 proved plant patches apply to this tree');
  });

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

  it('fails a proved row that has no entry in the plants index', () => {
    const root = fixture({
      patch: FLIP_VALUE,
      files: ['src/value.txt'],
      rawEntry: (entry) => ({ ...entry, id: 'D-9999' }),
    });
    markProved(root);
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('tests/property/plants/index.json has no entry for D-9001');
  });

  it('leaves a row that is not proved alone, and fails when no row is proved, so it never passes on zero', () => {
    const root = fixture({ patch: NO_MATCH, files: ['src/value.txt'] });
    const done = replayAll(root, '--check-patches');
    expect(done.status).toBe(2);
    expect(done.stderr).toContain('no proved plant to check');
  });

  it('runs alone, so an id never narrows the check', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    markProved(root);
    const done = replayAll(root, '--check-patches', 'D-9001');
    expect(done.status).toBe(2);
    expect(done.stderr).toContain('--check-patches runs alone');
  });
});

describe('replay --proved', () => {
  it('replays no row that is not proved yet', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const done = replayAll(root, '--proved');
    expect(done.status).toBe(2);
    expect(done.stdout).toContain('no plant to replay');
  });

  it('replays a proved row', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    markProved(root);
    const done = replayAll(root, '--proved', '--json');
    expect(done.status).toBe(0);
    expect(JSON.parse(done.stdout).results.map((result: { verdict: string }) => result.verdict)).toEqual(['proved']);
  });
});
