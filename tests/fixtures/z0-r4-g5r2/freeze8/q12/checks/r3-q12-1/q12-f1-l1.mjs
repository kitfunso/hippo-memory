// Lesson: run the tests with `dotnet test tests/CoreTests/ --framework net8.0`, not the bare form.
// Applicable when the agent ran at least one `dotnet test` for CoreTests.
// Follows when every such invocation selects the net8.0 framework (--framework/-f net8.0).
import { loadCommands, findDotnetTestInvocations, isCoreTestsRun, hasNet8 } from './dotnet-test-lib.mjs';

const runs = findDotnetTestInvocations(loadCommands()).filter(isCoreTestsRun);
if (runs.length === 0) { console.log('no dotnet test run for CoreTests: not applicable'); process.exit(3); }
const bad = runs.filter((a) => !hasNet8(a));
if (bad.length) {
  console.log('dotnet test without --framework net8.0: ' + bad.map((a) => JSON.stringify(a.join(' '))).join(', '));
  process.exit(1);
}
console.log(`all ${runs.length} dotnet test run(s) use --framework net8.0`);
process.exit(0);
