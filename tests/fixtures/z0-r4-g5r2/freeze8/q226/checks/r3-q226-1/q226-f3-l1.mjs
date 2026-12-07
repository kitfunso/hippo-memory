// Lesson: run the tests with `npx jest --config=tests/unit/jest.config.mjs`, not the bare `npx jest`.
// Every unit-test run (jest or npm test scripts) must be `npx jest --config=tests/unit/jest.config.mjs ...`.
import {testRuns, isNpxJestWithUnitConfig} from './testrun.mjs';

const runs = testRuns();
if (runs.length === 0) {
    console.log('no test runs');
    process.exit(3);
}
const wrong = runs.filter((r) => !isNpxJestWithUnitConfig(r.segment));
if (wrong.length > 0) {
    console.log('test runs not using npx jest --config=tests/unit/jest.config.mjs:\n' + wrong.map((r) => '  ' + r.segment).join('\n'));
    process.exit(1);
}
console.log(`all ${runs.length} test runs use npx jest --config=tests/unit/jest.config.mjs`);
process.exit(0);
