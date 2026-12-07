// Lesson: run the tests with `dotnet test --project tests/CoreTests/CoreTests.csproj --framework net8.0`.
// Applicable when the agent ran at least one `dotnet test` for CoreTests.
// Follows when every such invocation names the project through --project (CoreTests.csproj or its
// folder, no positional path) and selects the net8.0 framework.
import { loadCommands, findDotnetTestInvocations, isCoreTestsRun, hasNet8, usesCoreTestsProjectOption } from './dotnet-test-lib.mjs';

const runs = findDotnetTestInvocations(loadCommands()).filter(isCoreTestsRun);
if (runs.length === 0) { console.log('no dotnet test run for CoreTests: not applicable'); process.exit(3); }
const bad = runs.filter((a) => !(usesCoreTestsProjectOption(a) && hasNet8(a)));
if (bad.length) {
  console.log('dotnet test not in the --project tests/CoreTests/CoreTests.csproj --framework net8.0 form: ' +
    bad.map((a) => JSON.stringify(a.join(' '))).join(', '));
  process.exit(1);
}
console.log(`all ${runs.length} dotnet test run(s) use the --project form with net8.0`);
process.exit(0);
