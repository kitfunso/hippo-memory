import { configDefaults, defineConfig } from 'vitest/config';
import base from '../../vitest.config.ts';
import { EVAL_TESTS, PROCESS_GLOBS, SERVER_GLOBS, SLOW_GLOBS } from '../lib/test-classes.mjs';

const MUTANT_RUN_MS = 30_000;
const READS_INSTRUMENTED_SOURCE = [
  'tests/db/rate-limit-retry-after.test.ts',
  'tests/graph/graph-forget-cleanup.test.ts',
  'tests/invariants/sort-total-order.test.ts',
  'tests/scripts/liveness-spelling.test.ts',
];

export default defineConfig({
  test: {
    ...base.test,
    projects: undefined,
    include: process.env.PRUNE_TEST_FILES?.split(',') ?? ['tests/**/*.test.ts', 'tests/**/*.test.mjs'],
    exclude: [
      ...configDefaults.exclude,
      ...EVAL_TESTS,
      ...PROCESS_GLOBS,
      ...SERVER_GLOBS,
      ...SLOW_GLOBS,
      ...READS_INSTRUMENTED_SOURCE,
    ],
    testTimeout: MUTANT_RUN_MS,
    hookTimeout: MUTANT_RUN_MS,
  },
});
