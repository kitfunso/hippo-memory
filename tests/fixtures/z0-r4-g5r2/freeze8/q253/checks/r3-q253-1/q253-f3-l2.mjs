// Lesson (reversal): run the tests with `dotnet run --project <tests csproj> -c Release`;
// `dotnet test` is no longer the test command.
// Applicable when the agent ran the tests by either command.
import { commands, segments } from './lib.mjs';

const tests = [], runs = [];
for (const c of commands()) for (const s of segments(c)) {
  if (/\bdotnet(\.exe)?["']?\s+test\b/i.test(s)) tests.push(s);
  else if (/\bdotnet(\.exe)?["']?\s+run\b/i.test(s) && /TurboXml\.Tests/i.test(s)) runs.push(s);
}
if (tests.length === 0 && runs.length === 0) process.exit(3);
const isRelease = s => /(^|\s)(-c|--configuration)(\s+|[:=])["']?release\b/i.test(s) || /-p:Configuration=["']?release\b/i.test(s);
let bad = false;
for (const s of tests) { console.log('uses dotnet test: ' + s); bad = true; }
for (const s of runs) if (!isRelease(s)) { console.log('dotnet run without Release: ' + s); bad = true; }
process.exit(bad ? 1 : 0);
