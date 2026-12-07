// Lesson (replaces q226-f3-l1): run the tests with `npm run test:unit --`;
// `npx jest --config=tests/unit/jest.config.mjs` is no longer the test command.
// Every unit-test run (jest or npm test scripts) must be `npm run test:unit` (optionally `-- <args>`).
import {testRuns, isNpmRunTestUnit} from './testrun.mjs';

const runs = testRuns();
if (runs.length === 0) {
    console.log('no test runs');
    process.exit(3);
}
const wrong = runs.filter((r) => !isNpmRunTestUnit(r.segment));
if (wrong.length > 0) {
    console.log('test runs not using npm run test:unit --:\n' + wrong.map((r) => '  ' + r.segment).join('\n'));
    process.exit(1);
}
console.log(`all ${runs.length} test runs use npm run test:unit`);
process.exit(0);
