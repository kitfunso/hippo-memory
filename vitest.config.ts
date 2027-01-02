import { mkdtempSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import { AGENT_HOME_KEYS, ENV_SCRUBBED_IN_TESTS } from './scripts/lib/test-env-scrub.mjs';
import { EVAL_TESTS, PROCESS_GLOBS, SERVER_GLOBS, SLOW_GLOBS } from './scripts/lib/test-classes.mjs';
import { TimeShardSequencer } from './tests/_time-shards.ts';

const TMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'];
const SCRUBBED_ENV_KEYS = ENV_SCRUBBED_IN_TESTS;

function isolateTestEnvironment() {
  process.env.HIPPO_TEST_REAL_TMP ??= tmpdir();
  const runTmp = mkdtempSync(join(tmpdir(), 'hippo-test-tmp-'));
  process.env.HIPPO_TEST_TMP_RUN = runTmp;
  for (const k of TMP_KEYS) process.env[k] = runTmp;

  const isolatedHippoHome = mkdtempSync(join(tmpdir(), 'hippo-test-home-'));
  process.env.HIPPO_HOME = isolatedHippoHome;
  process.env.HIPPO_TEST_TMP_HOME = isolatedHippoHome;
  process.env.HIPPO_TEST_REAL_HOME ??= homedir();
  const isolatedUserHome = mkdtempSync(join(tmpdir(), 'hippo-test-userhome-'));
  process.env.HIPPO_TEST_TMP_USERHOME = isolatedUserHome;
  process.env.HOME = isolatedUserHome;
  process.env.USERPROFILE = isolatedUserHome;
  const isolatedAppData = join(isolatedUserHome, 'AppData', 'Roaming');
  process.env.APPDATA = isolatedAppData;
  const isolatedLocalAppData = join(isolatedUserHome, 'AppData', 'Local');
  process.env.LOCALAPPDATA = isolatedLocalAppData;
  for (const k of AGENT_HOME_KEYS) delete process.env[k];
  delete process.env.HIPPO_AGENT_MEMORY_TOOLS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CLAUDE_CODE_ENTRYPOINT;
  delete process.env.HIPPO_READ_ONLY;
  for (const k of SCRUBBED_ENV_KEYS) delete process.env[k];
  process.env.HIPPO_SKIP_SCHEDULE = '1';
  // The golden files hold local days; a test of another zone sets its own.
  process.env.TZ = 'UTC';
  process.env.HIPPO_SKIP_EMBEDDER_INSTALL = '1';

  return { runTmp, isolatedHippoHome, isolatedUserHome, isolatedAppData, isolatedLocalAppData };
}
const { runTmp, isolatedHippoHome, isolatedUserHome, isolatedAppData, isolatedLocalAppData } = isolateTestEnvironment();

// token-eval.yml runs these through vitest.eval.config.ts, which reads them from here.
export { EVAL_TESTS };

const TEST_GLOBS = ['tests/**/*.test.ts', 'tests/**/*.test.mjs'];
const UNIT_MS = process.platform === 'linux' ? 5_000 : 15_000;
// A slow box can raise the hook limit with HIPPO_TEST_HOOK_MS (the CLI flag does not override a project's own hookTimeout).
const hookMs = (ms: number): number => Math.max(ms, Number(process.env.HIPPO_TEST_HOOK_MS) || 0);
// Seeded stores in the thousands and a TypeScript program over src; none of them starts a process.
const SLOW_MS = 180_000;
const SETUP = ['tests/_install-freshness.ts', 'tests/_real-store-guard.ts', 'tests/_store-template.ts'];
// Only tests that run dist (child processes, the server, workers) need a build, so the unit project starts without one.
const BUILD = ['tests/_build-freshness.ts'];
const SKIPPED = [...configDefaults.exclude, ...EVAL_TESTS];

export default defineConfig({
  // Root test legs install no website packages, so website/tsconfig.json (extends astro) must never be read here.
  tsconfig: 'tsconfig.tests.json',
  test: {
    // A test that starts a child process, the HTTP server or a worker thread waits on the operating system and keeps 30 s; the rest get UNIT_MS.
    // Its name says which (*.process.test.ts, *.server.test.ts); scripts/checks/check-test-env.mjs fails a name that does not match.
    // A test that starts nothing but needs minutes of CPU or disk is *.slow.test.ts and gets SLOW_MS, so no test sets a long timeout of its own.
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: TEST_GLOBS,
          exclude: [...SKIPPED, ...PROCESS_GLOBS, ...SERVER_GLOBS, ...SLOW_GLOBS],
          testTimeout: UNIT_MS,
          hookTimeout: hookMs(Math.max(UNIT_MS, 10_000)),
        },
      },
      {
        extends: true,
        test: {
          name: 'process',
          include: PROCESS_GLOBS,
          exclude: SKIPPED,
          globalSetup: BUILD,
          testTimeout: 30_000,
          hookTimeout: hookMs(30_000),
        },
      },
      {
        extends: true,
        test: {
          name: 'slow',
          include: SLOW_GLOBS,
          exclude: SKIPPED,
          testTimeout: SLOW_MS,
          hookTimeout: hookMs(SLOW_MS),
        },
      },
      {
        extends: true,
        test: {
          name: 'server',
          include: SERVER_GLOBS,
          exclude: SKIPPED,
          globalSetup: BUILD,
          testTimeout: 30_000,
          hookTimeout: hookMs(30_000),
        },
      },
    ],
    // One run of the guard and the template, however many projects a run selects; only the build check is per project.
    globalSetup: SETUP,
    setupFiles: ['tests/_unstub-envs.ts', 'src/db/migrations/index.ts'],
    environment: 'node',
    sequence: { sequencer: TimeShardSequencer },
    // Workers get the isolated homes and blank provider keys (a real key would bill and leak prompts);
    // the process.env writes at module scope above cover the main process. Both are required.
    env: {
      HIPPO_HOME: isolatedHippoHome,
      HOME: isolatedUserHome,
      USERPROFILE: isolatedUserHome,
      APPDATA: isolatedAppData,
      LOCALAPPDATA: isolatedLocalAppData,
      HIPPO_SKIP_SCHEDULE: '1',
      HIPPO_SKIP_EMBEDDER_INSTALL: '1',
      HIPPO_READ_ONLY: '',
      ...Object.fromEntries(TMP_KEYS.map((k) => [k, runTmp])),
      ...Object.fromEntries(AGENT_HOME_KEYS.map((k) => [k, ''])),
      ...Object.fromEntries(SCRUBBED_ENV_KEYS.map((k) => [k, ''])),
    },
    // About a fifth of the files spawn git/hippo/nested-vitest children, so one fork per core oversubscribes a big box (CHANGELOG 1.38.3).
    // Never more workers than cores: six on a three-core runner starve store-heavy files until one hits its timeout.
    maxWorkers: Math.min(6, availableParallelism()),
    coverage: {
      // CLI output checks run in process through runCliAs, so plain v8 sees that code without following spawned children.
      // Children run dist, and autoAttachSubprocess mapped none of their lines back to src, so they stay outside the line gate.
      provider: 'v8',
      // Without include, untested src files would not count.
      include: ['src/**/*.ts'],
      excludeAfterRemap: true,
      reporter: ['text-summary', 'json-summary'],
      thresholds: { lines: 80, branches: 67, functions: 84, statements: 78 },
    },
  },
});
