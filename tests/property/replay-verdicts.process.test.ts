import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const REPLAY = join(ROOT, 'scripts', 'defects', 'replay.mjs');
const ASSERTION = 'reads the good value';
const FAILURE = "to be 'good'";
const OWNER_FILE = 'tests/property/fixture-owner.test.ts';

const OWNER_TEST = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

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

const ownerBeside = (other: string): string => `${OWNER_TEST}
${other}
`;

const OTHER_SKIPPED = ownerBeside(`it.skip('runs only on another platform', () => {
  expect(true).toBe(false);
});`);

const OTHER_FAILS = ownerBeside(`it('fails on its own', () => {
  expect('other').toBe('fine');
});`);

const PINNED_SKIPPED = `import { it } from 'vitest';

it('${ASSERTION}', (ctx) => {
  ctx.skip();
});
`;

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

const FLIP_VALUE = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-good
+bad
`;

const NO_MATCH = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-nothing like the file
+bad
`;

const WORKER_KILLED = ownerBeside(`it('ends its worker once the pinned test has passed', async () => {
  await new Promise((done) => setTimeout(done, 1000));
  process.kill(process.pid, 'SIGKILL');
});`);

const AFTER_ALL_THROWS = ownerBeside(`import { afterAll } from 'vitest';

afterAll(() => {
  throw new Error('teardown broke');
});`);

const fakeVitest = (end: string): string => `import { writeFileSync } from 'node:fs';
const out = process.argv.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
const planted = out.endsWith('.replay-plant.json');
const state = planted ? 'failed' : 'passed';
const errors = planted ? [${JSON.stringify(`expected 'bad' ${FAILURE}`)}] : [];
const test = { title: ${JSON.stringify(ASSERTION)}, state, errors };
const owner = { id: process.cwd() + '/${OWNER_FILE}', state, errors: [], suiteErrors: [], tests: [test] };
writeFileSync(out, JSON.stringify({ reason: state, unhandled: [], modules: [owner], closed: { drained: true, errors: [] } }));
${end}
`;

const HUNG_VITEST = fakeVitest('setInterval(() => {}, 1000);');
const EXIT_TWO_VITEST = fakeVitest('process.exitCode = planted ? 2 : 0;');

const PIN_TEXT = JSON.stringify(`expected 'bad' ${FAILURE}`);

const ownerWith = (
  hooks: string[],
  setupCode: string,
  body = "expect(value()).not.toBe('');",
): string => `import { readFileSync } from 'node:fs';
import { ${[...hooks, 'expect', 'it'].join(', ')} } from 'vitest';

const value = () => readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim();
const refuse = (message: string): void => {
  if (value() !== 'good') throw new Error(message);
};

${setupCode}

it('${ASSERTION}', () => {
  ${body}
});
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

const HANGS_UNDER_PLANT = `import { readFileSync } from 'node:fs';
import { it } from 'vitest';

it('${ASSERTION}', async () => {
  if (readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') await new Promise(() => {});
});
`;

const flakySibling = (options: string): string =>
  ownerBeside(`import { afterEach, describe } from 'vitest';

let attempts = 0;

describe('a flaky sibling', ${options}() => {
  afterEach(() => {
    attempts += 1;
    if (attempts === 1) throw new Error('flaky teardown');
  });

  it('passes on its own', () => {});
});`);

const SETUP_BREAKS_ON_RESTORE = ownerWith(
  ['beforeEach'],
  `import { existsSync, writeFileSync } from 'node:fs';

const ranOnce = new URL('../../ran-once', import.meta.url);

beforeEach(() => {
  if (existsSync(ranOnce)) throw new Error('setup ran twice');
  writeFileSync(ranOnce, '');
});`,
  "expect(value()).toBe('good');",
);

const pinnedAs = (registration: string): string => `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const check = (): void => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
};

${registration}
`;

const SIBLING_SKIPS = ownerBeside(`import { beforeEach, describe } from 'vitest';

describe('on another platform', () => {
  beforeEach((ctx) => ctx.skip());

  it('runs only there', () => {
    expect(true).toBe(false);
  });
});`);

const SHORT_TIMEOUT_CONFIG = 'export default { test: { testTimeout: 500 } };\n';
const RETRY_CONFIG = 'export default { test: { retry: 1 } };\n';
const TEARDOWN_CONFIG = "export default { test: { globalSetup: ['tests/property/teardown.mjs'] } };\n";
const TEARDOWN_TIMER_CONFIG =
  "export default { test: { globalSetup: ['tests/property/teardown.mjs'], teardownTimeout: 1000 } };\n";
const teardownThat = (act: string): string => `import { readFileSync } from 'node:fs';

export default function setup() {
  return () => {
    if (readFileSync('src/value.txt', 'utf8').trim() !== 'good') ${act};
  };
}
`;
const TEARDOWN_THROWS = teardownThat("throw new Error('global teardown broke')");
const TEARDOWN_LEAVES_TIMER = teardownThat('setInterval(() => {}, 1000)');
const TEARDOWN_REJECTS_LATE = teardownThat(
  "return new Promise((_, reject) => process.once('beforeExit', () => setImmediate(() => reject(new Error('late teardown broke')))))",
);

const UNBUILT_OWNER = 'tests/property/unbuilt-owner.test.ts';
const UNBUILT_TEST = `import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(existsSync(new URL('../../dist', import.meta.url))).toBe(false);
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const TOUCH_OTHER = `diff --git a/src/other.txt b/src/other.txt
--- a/src/other.txt
+++ b/src/other.txt
@@ -1 +1 @@
-a
+b
`;

const folders: string[] = [];

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly patch: string;
  readonly files: string[];
  readonly build?: PlantEntry['build'];
  readonly scripts?: Record<string, string>;
  readonly ownerTest?: string;
  readonly ownerFile?: string;
  readonly inside?: string;
  readonly failure?: string;
  readonly rawEntry?: (entry: PlantEntry) => object;
  readonly extra?: Record<string, string>;
}

function fixture({
  patch,
  files,
  build = 'none',
  scripts = {},
  ownerTest = OWNER_TEST,
  ownerFile = OWNER_FILE,
  inside,
  failure = FAILURE,
  rawEntry = (entry) => entry,
  extra = {},
}: Fixture): string {
  const root = mkdtempSync(join(inside ?? tmpdir(), 'replay-fixture-'));
  folders.push(root);
  const row: DefectRow = {
    id: 'D-9001',
    behaviour: 'the value is not good',
    sources: ['abc1234'],
    state: 'written',
    test: ownerFile,
  };
  const ledger: Ledger = { frozenAt: 'abc1234', rows: [row], intake: [] };
  const entry: PlantEntry = {
    id: 'D-9001',
    patch: 'tests/property/plants/D-9001.patch',
    files,
    owner: row.state === 'written' ? row.test : '',
    assertion: ASSERTION,
    failure,
    build,
  };
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  put('package.json', JSON.stringify({ type: 'module', scripts }));
  put('src/value.txt', 'good\n');
  put('src/other.txt', 'a\n');
  put(ownerFile, ownerTest);
  put('tests/property/defect-ledger.json', formatJson(ledger));
  put('tests/property/plants/index.json', JSON.stringify([rawEntry(entry)]));
  put('tests/property/plants/D-9001.patch', patch);
  for (const [file, text] of Object.entries(extra)) put(file, text);
  spawnSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

interface Phase {
  readonly result: string;
  readonly kind?: string;
  readonly detail: string;
}

interface Replayed {
  readonly status: number | null;
  readonly stdout: string;
  readonly report: { results: Array<{ verdict: string; clean: Phase; plant: Phase | null; restore: Phase | null }> };
}

function replayWith(root: string, env: NodeJS.ProcessEnv, ...flags: string[]): Replayed {
  const modules = join(ROOT, 'node_modules');
  const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', modules, ...flags, 'D-9001'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const stdout = done.stdout ?? '';
  const report = flags.includes('--json') ? JSON.parse(stdout) : { results: [] };
  return { status: done.status, stdout, report };
}

const replay = (root: string, ...flags: string[]): Replayed => replayWith(root, {}, ...flags);

const ledgerText = (root: string): string => readFileSync(join(root, 'tests/property/defect-ledger.json'), 'utf8');

const unpinnedOnPlant = (root: string): void => {
  const before = ledgerText(root);
  const { status, report } = replay(root, '--json', '--write');
  const [result] = report.results;
  expect(status).toBe(2);
  expect(result?.verdict).toBe('setup');
  expect(result?.clean.result).toBe('PASS');
  expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'unpinned' });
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
    expect(done.stdout).toContain('setup error, not proved');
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
    expect(result?.verdict).toBe('setup');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'build' });
    expect(result?.plant).toBeNull();
  });

  it('proves a row when the plant fails the pinned test and the restore passes, and writes it', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.clean.result).toBe('PASS');
    expect(result?.plant?.result).toBe('FAIL');
    expect(result?.restore?.result).toBe('PASS');
    const row = JSON.parse(ledgerText(root)).rows[0];
    expect(row).toMatchObject({ state: 'proved', plant: 'tests/property/plants/D-9001.patch' });
  });

  it('proves a row when the owner file skips another test, as a platform skip does', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: OTHER_SKIPPED });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect([result?.clean.result, result?.plant?.result, result?.restore?.result]).toEqual(['PASS', 'FAIL', 'PASS']);
  });

  it('reports a skipped pinned test as a setup error and runs no plant', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: PINNED_SKIPPED });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('setup');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.clean.detail).toContain(`test "${ASSERTION}"`);
    expect(result?.plant).toBeNull();
  });

  it('fails the clean run when another test in the owner file fails, and runs no plant', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: OTHER_FAILS });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(1);
    expect(result?.verdict).toBe('fail');
    expect(result?.clean.result).toBe('FAIL');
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
    unpinnedOnPlant(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }));
  });

  it('never counts a timeout of the pinned test as proof, even when its message holds the pinned text', () => {
    const extra = { 'vitest.config.mjs': SHORT_TIMEOUT_CONFIG };
    const ownerTest = HANGS_UNDER_PLANT;
    unpinnedOnPlant(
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
    expect(result?.verdict).toBe('setup');
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'unpinned' });
    expect(result?.plant?.detail).toContain('afterEach');
  });

  it('proves a row when the pinned text comes from a helper the body of the pinned test calls', () => {
    const ownerTest = ownerWith([], '', `refuse(${PIN_TEXT});`);
    const { status, report } = replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json');
    expect(status).toBe(0);
    expect(report.results[0]?.verdict).toBe('proved');
  });

  it('proves a row when another test in the owner file skips itself on purpose', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: SIBLING_SKIPS });
    const { status, report } = replay(root, '--json');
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
    expect(result?.verdict).toBe('setup');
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
    expect(result?.verdict).toBe('setup');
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
    const outer = mkdtempSync(join(tmpdir(), 'replay-outer-'));
    folders.push(outer);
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
    const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', join(ROOT, 'node_modules')], {
      encoding: 'utf8',
    });
    expect(done.status).toBe(0);
    expect(done.stdout.split(/\r?\n/)).toEqual(
      expect.arrayContaining(['D-9002   listed, no plant to replay', '1 of 2 ledger rows proved']),
    );
  });
});

describe('a replay that cannot trust the run of its owner test', () => {
  const setupOnClean = (done: Replayed, detail: string): void => {
    const [result] = done.report.results;
    expect(done.status).toBe(2);
    expect(result?.verdict).toBe('setup');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.clean.detail).toContain(detail);
    expect(result?.plant).toBeNull();
  };

  const setupOnPlant = (done: Replayed, detail: string): void => {
    const [result] = done.report.results;
    expect(done.status).toBe(2);
    expect(result?.verdict).toBe('setup');
    expect(result?.clean.result).toBe('PASS');
    expect(result?.plant).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.plant?.detail).toContain(detail);
    expect(result?.restore).toBeNull();
  };

  const fakeModules = (script: string): string => {
    const fake = mkdtempSync(join(tmpdir(), 'replay-fake-'));
    folders.push(fake);
    mkdirSync(join(fake, 'vitest'));
    writeFileSync(join(fake, 'vitest', 'vitest.mjs'), script);
    return fake;
  };

  it('reports a runner that wrote a passing report and then hung as a setup error', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    setupOnClean(replay(root, '--json', '--node-modules', fakeModules(HUNG_VITEST), '--timeout', '3'), 'ran past 3 s');
  });

  it('reports a runner that wrote the pinned failure and then exited with a code other than 1 as a setup error', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    setupOnPlant(replay(root, '--json', '--node-modules', fakeModules(EXIT_TWO_VITEST)), 'exit code 2');
  });

  it('reports a global teardown that throws after the report is written as a setup error', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_THROWS };
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], extra });
    setupOnPlant(replay(root, '--json'), 'global teardown broke');
  });

  it('reports a vitest that had to force its exit after a teardown left a timer as a setup error', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_TIMER_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_LEAVES_TIMER };
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], extra });
    setupOnPlant(replay(root, '--json'), 'did not shut down by itself');
  });

  it('reports a global teardown that rejects after the process first drains as a setup error', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_REJECTS_LATE };
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], extra });
    setupOnPlant(replay(root, '--json'), 'late teardown broke');
  });

  it.each([
    ['an it.each table', `it.each([1])('${ASSERTION}', () => check());`],
    ['a skipIf chain', `it.skipIf(false)('${ASSERTION}', () => check());`],
    ['a named handler', `it('${ASSERTION}', check);`],
  ])(
    'refuses a pinned test registered through %s before it runs anything, and names the form it reads',
    (_form, registration) => {
      const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: pinnedAs(registration) });
      setupOnClean(replay(root, '--json'), "it('title', () => {...})");
    },
  );

  it.each([
    ['the config', '', { 'vitest.config.mjs': RETRY_CONFIG }, 'a afterEach hook of "passes on its own" failed'],
    ['its describe block', '{ retry: 1 }, ', {}, 'test "passes on its own" ran more than once'],
  ])(
    'runs each test once when %s asks for a retry, so a hook that fails once is never erased',
    (_where, options, extra, detail) => {
      const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: flakySibling(options), extra });
      setupOnClean(replay(root, '--json'), detail);
    },
  );

  it('reports a failed beforeEach of the pinned test in the clean run as a setup error, not a failure', () => {
    const ownerTest = ownerWith(['beforeEach'], "beforeEach(() => {\n  throw new Error('setup broke');\n});");
    setupOnClean(replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json'), 'beforeEach');
  });

  it('reports a failed beforeEach of the pinned test in the restore run as a setup error, not a failure', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: SETUP_BREAKS_ON_RESTORE });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('setup');
    expect([result?.clean.result, result?.plant?.result]).toEqual(['PASS', 'FAIL']);
    expect(result?.restore).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.restore?.detail).toContain('setup ran twice');
  });

  it('reports a worker killed after the pinned test passed as a setup error', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: WORKER_KILLED });
    setupOnClean(replay(root, '--json'), 'vitest');
  });

  it('reports an afterAll that throws after the report is written as a setup error', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: AFTER_ALL_THROWS });
    setupOnClean(replay(root, '--json'), 'teardown broke');
  });

  it("leaves the caller's GIT_DIR and GIT_INDEX_FILE alone, so a replay from a git hook reads its own tree", () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const decoys = mkdtempSync(join(tmpdir(), 'replay-decoy-'));
    folders.push(decoys);
    const env = { GIT_DIR: join(decoys, 'git-dir'), GIT_INDEX_FILE: join(decoys, 'index') };
    const done = replayWith(root, env, '--json');
    expect(done.status).toBe(0);
    expect(done.report.results[0]?.verdict).toBe('proved');
    expect(readdirSync(decoys)).toEqual([]);
  });

  it('refuses a plant whose owner is not the test its row names, before it runs anything', () => {
    const rawEntry = (entry: PlantEntry) => ({ ...entry, owner: 'tests/property/other-owner.test.ts' });
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], rawEntry });
    setupOnClean(replay(root, '--json'), 'is not the owner tests/property/other-owner.test.ts');
  });

  it.each([
    'tests/property/fixture-owner.process.test.ts',
    'tests/property/fixture-owner.process.test.mjs',
    'tests/property/fixture-owner.server.test.mjs',
  ])('refuses a plant that asks for no build when its owner %s runs dist', (ownerFile) => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerFile });
    setupOnClean(replay(root, '--json'), 'runs dist, so build cannot be none');
  });

  it('gives each build kind its own clean tree, so a dist build never shows in a plant that asks for none', () => {
    const scripts = { build: `node -e "require('fs').mkdirSync('dist',{recursive:true})"` };
    const root = fixture({
      patch: FLIP_VALUE,
      files: ['src/value.txt'],
      build: 'dist',
      scripts,
      ownerTest: PINNED_SKIPPED,
    });
    const ledgerFile = join(root, 'tests/property/defect-ledger.json');
    const ledger: Ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    const row: DefectRow = { ...ledger.rows[0]!, id: 'D-9002', state: 'written', test: UNBUILT_OWNER };
    writeFileSync(ledgerFile, formatJson({ ...ledger, rows: [...ledger.rows, row] }));
    const indexFile = join(root, 'tests/property/plants/index.json');
    const plants: PlantEntry[] = JSON.parse(readFileSync(indexFile, 'utf8'));
    const patch = 'tests/property/plants/D-9002.patch';
    const entry: PlantEntry = { ...plants[0]!, id: 'D-9002', patch, owner: UNBUILT_OWNER, build: 'none' };
    writeFileSync(indexFile, JSON.stringify([...plants, entry]));
    writeFileSync(join(root, patch), FLIP_VALUE);
    writeFileSync(join(root, UNBUILT_OWNER), UNBUILT_TEST);
    const modules = join(ROOT, 'node_modules');
    const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', modules, '--json'], {
      encoding: 'utf8',
    });
    const results: Replayed['report']['results'] = JSON.parse(done.stdout).results;
    expect(results.map((result) => result.verdict)).toEqual(['setup', 'proved']);
    expect(results[1]?.clean.result).toBe('PASS');
  });
});
