import base from './stryker.config.mjs';

if (process.argv.includes('--testFiles')) {
  throw new Error(
    'The static pass takes its test files from PRUNE_TEST_FILES (a comma list), not --testFiles: with --testFiles Stryker turns a static mutant on only after its module has loaded, so the mutant never runs. Drop --testFiles and set PRUNE_TEST_FILES.',
  );
}

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default { ...base, ignoreStatic: false, jsonReporter: { fileName: 'reports/prune/mutation-static.json' } };
