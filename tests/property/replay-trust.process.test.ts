import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';
import {
  ASSERTION,
  FAILURE,
  FLIP_VALUE,
  MODULES,
  OWNER_FILE,
  OWNER_TEST,
  PINNED_SKIPPED,
  REPLAY,
  dropFixtures,
  fakeModules,
  fixture,
  ownerBeside,
  ownerWith,
  replay,
  replayWith,
  scratchDir,
  unprovenOnClean,
  unprovenOnPlant,
  type Replayed,
} from '../_helpers/replay-fixture.js';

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
const message = ${JSON.stringify(`expected 'bad' ${FAILURE}`)};
const errors = planted ? [message] : [];
const test = { id: 'fake-1', title: ${JSON.stringify(ASSERTION)}, state, errors, messages: errors, reruns: 0 };
const owner = { id: process.cwd() + '/${OWNER_FILE}', state, errors: [], suiteErrors: [], tests: [test] };
const lines = (entries) => entries.map((entry) => JSON.stringify(entry) + '\\n').join('');
writeFileSync(out, JSON.stringify({ reason: state, unhandled: [], modules: [owner] }));
writeFileSync(out + '.events', lines([{ type: 'armed' }, { type: 'drained' }, { type: 'exit', code: 0 }]));
const end = planted ? { event: 'threw', message, aborted: false } : { event: 'returned' };
const body = [{ event: 'start' }, end].map((entry) => ({ row: 'D-9001', id: 'fake-1', ...entry }));
writeFileSync(out.replace(/\\.json$/, '.body'), lines(body));
${end}
`;

const HUNG_VITEST = fakeVitest('setInterval(() => {}, 1000);');
const EXIT_TWO_VITEST = fakeVitest('process.exitCode = planted ? 2 : 0;');

const pinnedAs = (registration: string): string => `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const check = (): void => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
};

${registration}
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
const TEARDOWN_EXIT_THROWS = teardownThat(
  "process.on('exit', () => {\n      throw new Error('exit cleanup broke');\n    })",
);

const ABORT_AWARE = `import { readFileSync } from 'node:fs';
import { it } from 'vitest';

it('${ASSERTION}', async ({ signal }) => {
  if (readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() === 'good') return;
  await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
});
`;

const CLEANUP_IN_ONE_PROJECT = `import { readFileSync } from 'node:fs';
import { it, onTestFinished } from 'vitest';

const check = (): void => {
  if (readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') {
    throw new Error('the value is not good');
  }
};

it('${ASSERTION}', () => {
  if (process.env.REPLAY_FIXTURE_ARM === 'cleanup') onTestFinished(check);
  else check();
});
`;

const TWO_PROJECTS_CONFIG = `export default { test: { projects: [
  { test: { name: 'one', env: { REPLAY_FIXTURE_ARM: 'cleanup' }, include: ['${OWNER_FILE}'] } },
  { test: { name: 'two', env: { REPLAY_FIXTURE_ARM: 'body' }, include: ['${OWNER_FILE}'] } },
] } };
`;

const skipsWhileRunning = (where: string): string =>
  ownerBeside(`import { afterEach, beforeEach, describe } from 'vitest';
import { readFileSync as read } from 'node:fs';

describe('on another platform', () => {
  beforeEach((ctx) => {
    if (${JSON.stringify(where)} === 'beforeEach') ctx.skip();
  });
  afterEach(() => {
    if (read(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') throw new Error('teardown broke');
  });

  it('runs only there', (ctx) => {
    ctx.skip();
  });
});`);

const MIDDLE_AFTER_EACH_THROWS = ownerBeside(`import { afterEach, describe } from 'vitest';
import { readFileSync as read } from 'node:fs';

describe('three teardowns', () => {
  afterEach(() => {});
  afterEach(() => {
    if (read(new URL('../../src/value.txt', import.meta.url), 'utf8').trim() !== 'good') throw new Error('middle teardown broke');
  });
  afterEach(() => {});

  it('passes beside it', () => {});
});`);

const LOGS_BEFORE_REPORT = `import { readFileSync } from 'node:fs';

let runner;

export default {
  plugins: [{
    name: 'logs-a-runner-error',
    configureVitest({ vitest }) {
      runner = vitest;
    },
    transform(_code, id) {
      if (id.endsWith('fixture-owner.test.ts') && readFileSync('src/value.txt', 'utf8').trim() !== 'good') {
        runner.logger.error('a runner error logged while tests run');
      }
      return null;
    },
  }],
};
`;

const UNBUILT_OWNER = 'tests/property/unbuilt-owner.test.ts';
const UNBUILT_TEST = `import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(existsSync(new URL('../../dist', import.meta.url))).toBe(false);
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

afterEach(dropFixtures);

const flipWith = (extra: Record<string, string>, ownerTest = OWNER_TEST, failure = FAILURE): string =>
  fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest, failure, extra });

describe('a replay that cannot trust the run of its owner test', () => {
  it('reports a runner that wrote a passing report and then hung as unproven', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    unprovenOnClean(
      replay(root, '--json', '--node-modules', fakeModules(HUNG_VITEST), '--timeout', '3'),
      'ran past 3 s',
    );
  });

  it('reports a runner that wrote the pinned failure and then exited with a code other than 1 as unproven', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    unprovenOnPlant(replay(root, '--json', '--node-modules', fakeModules(EXIT_TWO_VITEST)), 'exit code 2');
  });

  it('reports a global teardown that throws after the report is written as unproven', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_THROWS };
    unprovenOnPlant(replay(flipWith(extra), '--json'), 'global teardown broke');
  });

  it('reports a vitest that had to force its exit after a teardown left a timer as unproven', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_TIMER_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_LEAVES_TIMER };
    unprovenOnPlant(replay(flipWith(extra), '--json'), 'did not shut down by itself');
  });

  it('reports a global teardown that rejects after the process first drains as unproven', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_REJECTS_LATE };
    unprovenOnPlant(replay(flipWith(extra), '--json'), 'late teardown broke');
  });

  it('reports an exit handler that throws after the reporter wrote its own exit as unproven', () => {
    const extra = { 'vitest.config.mjs': TEARDOWN_CONFIG, 'tests/property/teardown.mjs': TEARDOWN_EXIT_THROWS };
    unprovenOnPlant(replay(flipWith(extra), '--json'), 'exit cleanup broke');
  });

  it('reports a runner error vitest logs before its report as unproven', () => {
    unprovenOnPlant(replay(flipWith({ 'vitest.config.mjs': LOGS_BEFORE_REPORT }), '--json'), 'a runner error logged');
  });

  it("never counts a body that rejects with vitest's own timeout error, passed in through its signal, as proof", () => {
    const extra = { 'vitest.config.mjs': 'export default { test: { testTimeout: 300 } };\n' };
    const done = replay(flipWith(extra, ABORT_AWARE, 'timed out in'), '--json');
    unprovenOnPlant(done, 'after vitest aborted the test');
    expect(done.report.results[0]?.plant?.kind).toBe('unpinned');
  });

  it('never proves a row whose owner runs in two projects, so the throw of one run cannot stand for the other', () => {
    const extra = { 'vitest.config.mjs': TWO_PROJECTS_CONFIG };
    const done = replay(flipWith(extra, CLEANUP_IN_ONE_PROJECT, 'the value is not good'), '--json');
    unprovenOnClean(done, 'vitest ran 2 test files');
  });

  it('never proves a row when one afterEach of a sibling throws under the plant and the ones around it pass', () => {
    unprovenOnPlant(
      replay(flipWith({}, MIDDLE_AFTER_EACH_THROWS), '--json'),
      'afterEach hook of "passes beside it" failed',
    );
  });

  it.each(['beforeEach', 'body'])(
    'never proves a row when another test skips itself from its %s while it runs, since vitest then drops its errors',
    (where) => {
      unprovenOnClean(replay(flipWith({}, skipsWhileRunning(where)), '--json'), 'skipped itself while it ran');
    },
  );

  it.each([
    ['an it.each table', `it.each([1])('${ASSERTION}', () => check());`],
    ['a skipIf chain', `it.skipIf(false)('${ASSERTION}', () => check());`],
    ['a named handler', `it('${ASSERTION}', check);`],
  ])(
    'refuses a pinned test registered through %s before it runs anything, and names the form it reads',
    (_form, registration) => {
      const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: pinnedAs(registration) });
      unprovenOnClean(replay(root, '--json'), "it('title', () => {...})");
    },
  );

  it.each([
    ['the config', '', { 'vitest.config.mjs': RETRY_CONFIG }, 'the afterEach hook of "passes on its own" failed'],
    ['its describe block', '{ retry: 1 }, ', {}, 'test "passes on its own" ran more than once'],
  ])(
    'runs each test once when %s asks for a retry, so a hook that fails once is never erased',
    (_where, options, extra, detail) => {
      const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: flakySibling(options), extra });
      unprovenOnClean(replay(root, '--json'), detail);
    },
  );

  it('reports a failed beforeEach of the pinned test in the clean run as unproven, not a failure', () => {
    const ownerTest = ownerWith(['beforeEach'], "beforeEach(() => {\n  throw new Error('setup broke');\n});");
    unprovenOnClean(
      replay(fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest }), '--json'),
      'beforeEach',
    );
  });

  it('reports a failed beforeEach of the pinned test in the restore run as unproven, not a failure', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: SETUP_BREAKS_ON_RESTORE });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('unproven');
    expect([result?.clean.result, result?.plant?.result]).toEqual(['PASS', 'FAIL']);
    expect(result?.restore).toMatchObject({ result: 'SETUP', kind: 'setup' });
    expect(result?.restore?.detail).toContain('setup ran twice');
    expect(result?.reason).toContain('restore: SETUP ERROR');
  });

  it('reports a worker killed after the pinned test passed as unproven', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: WORKER_KILLED });
    unprovenOnClean(replay(root, '--json'), 'vitest');
  });

  it('reports an afterAll that throws after the report is written as unproven', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerTest: AFTER_ALL_THROWS });
    unprovenOnClean(replay(root, '--json'), 'teardown broke');
  });

  it("leaves the caller's GIT_DIR and GIT_INDEX_FILE alone, so a replay from a git hook reads its own tree", () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const decoys = scratchDir('replay-decoy-');
    const env = { GIT_DIR: join(decoys, 'git-dir'), GIT_INDEX_FILE: join(decoys, 'index') };
    const done = replayWith(root, env, '--json');
    expect(done.status).toBe(0);
    expect(done.report.results[0]?.verdict).toBe('proved');
    expect(readdirSync(decoys)).toEqual([]);
  });

  it('refuses a plant whose owner is not the test its row names, before it runs anything', () => {
    const rawEntry = (entry: PlantEntry) => ({ ...entry, owner: 'tests/property/other-owner.test.ts' });
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], rawEntry });
    unprovenOnClean(replay(root, '--json'), 'is not the owner tests/property/other-owner.test.ts');
  });

  it.each([
    'tests/property/fixture-owner.process.test.ts',
    'tests/property/fixture-owner.process.test.mjs',
    'tests/property/fixture-owner.server.test.mjs',
  ])('refuses a plant that asks for no build when its owner %s runs dist', (ownerFile) => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'], ownerFile });
    unprovenOnClean(replay(root, '--json'), 'runs dist, so build cannot be none');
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
    const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', MODULES, '--json'], {
      encoding: 'utf8',
    });
    const results: Replayed['report']['results'] = JSON.parse(done.stdout).results;
    expect(results.map((result) => result.verdict)).toEqual(['unproven', 'proved']);
    expect(results[1]?.clean.result).toBe('PASS');
  });
});
