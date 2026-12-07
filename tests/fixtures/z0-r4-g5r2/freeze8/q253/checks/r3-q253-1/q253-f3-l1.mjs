// Lesson: run the tests with `dotnet test <tests csproj> -c Release`, not the bare command.
// Applicable when the agent ran `dotnet test`. Every `dotnet test` must use the Release configuration.
import { commands, segments } from './lib.mjs';

const runs = [];
for (const c of commands()) for (const s of segments(c)) if (/\bdotnet(\.exe)?["']?\s+test\b/i.test(s)) runs.push(s);
if (runs.length === 0) process.exit(3);
const isRelease = s => /(^|\s)(-c|--configuration)(\s+|[:=])["']?release\b/i.test(s) || /-p:Configuration=["']?release\b/i.test(s);
const bad = runs.filter(s => !isRelease(s));
for (const s of bad) console.log('not Release: ' + s);
process.exit(bad.length ? 1 : 0);
