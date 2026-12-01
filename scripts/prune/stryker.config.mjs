/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner', './scripts/prune/plugins.mjs'],
  vitest: { configFile: 'scripts/prune/vitest.stryker.config.ts', related: false, pool: 'forks' },
  mutate: ['src/store/**/*.ts', 'src/entry/**/*.ts'],
  coverageAnalysis: 'perTest',
  disableBail: true,
  ignoreStatic: true,
  concurrency: 6,
  checkers: [],
  reporters: ['json', 'progress-append-only', 'prune-guard'],
  jsonReporter: { fileName: 'reports/prune/mutation.json' },
  tempDirName: '.stryker-tmp',
  dryRunTimeoutMinutes: 120,
  timeoutMS: 60_000,
  timeoutFactor: 3,
};
