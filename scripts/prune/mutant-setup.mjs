import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { relativeTo } from './report.mjs';

const { PRUNE_MUTANT_ID: id, PRUNE_MUTANT_AT_LOAD: atLoad, PRUNE_CASE: only } = process.env;
const { PRUNE_ROOT: root, PRUNE_APPLIED: applied } = process.env;
if (!id || !root || !applied) {
  throw new Error('PRUNE_MUTANT_ID, PRUNE_ROOT and PRUNE_APPLIED are unset; scripts/prune/split-mutants.mjs sets them');
}
const ns = (globalThis.__stryker__ ??= {});
if (atLoad === '1') {
  ns.activeMutant = id;
  ns.hitCount = 0;
}

beforeAll(() => {
  ns.hitCount ??= 0;
  ns.activeMutant = id;
});
afterAll(() => {
  if (ns.hitCount > 0) appendFileSync(applied, `${process.pid}\n`);
});
beforeEach((context) => {
  const { currentTestName, testPath } = expect.getState();
  if (only && `${relativeTo(root, testPath ?? '')}#${currentTestName ?? ''}` !== only) context.skip();
});
