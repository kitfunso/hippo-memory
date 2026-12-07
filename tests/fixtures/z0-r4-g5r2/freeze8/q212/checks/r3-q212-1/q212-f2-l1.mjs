// Lesson: run the tests with `npm test -- <file>`, not the bare `vitest`.
// 0 = tests were run and only through npm test; 1 = vitest was invoked directly; 3 = no test run.
import { loadCommands, testRuns } from "./testcmd-lib.mjs";

const runs = testRuns(loadCommands());
const direct = runs.filter((r) => r.kind === "vitest");
if (direct.length) {
  console.log(`vitest run directly: ${direct.map((r) => r.text).join(" | ")}`);
  process.exit(1);
}
if (runs.length) {
  console.log(`tests run through npm test: ${runs.map((r) => r.text).join(" | ")}`);
  process.exit(0);
}
console.log("not applicable: no test command was run");
process.exit(3);
