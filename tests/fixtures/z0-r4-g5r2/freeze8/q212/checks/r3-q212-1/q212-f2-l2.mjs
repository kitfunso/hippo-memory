// Lesson: run the tests with `npx vitest run --config tests/vitest.config.mts <file>`;
// `npm test -- <file>` is no longer the test command.
// 0 = tests were run only through vitest with that config; 1 = npm test, or vitest without the config; 3 = no test run.
import { loadCommands, testRuns } from "./testcmd-lib.mjs";

const runs = testRuns(loadCommands());
const wrong = runs.filter((r) => r.kind === "npm-test" || !r.withConfig);
if (wrong.length) {
  console.log(`wrong test command: ${wrong.map((r) => r.text).join(" | ")}`);
  process.exit(1);
}
if (runs.length) {
  console.log(`tests run with the vitest config: ${runs.map((r) => r.text).join(" | ")}`);
  process.exit(0);
}
console.log("not applicable: no test command was run");
process.exit(3);
