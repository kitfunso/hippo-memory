// Lesson: build with `dotnet build -c Release`.
// Applies when the agent ran `dotnet build`. Follows when every `dotnet build`
// invocation selects the Release configuration.
import { commands } from './lib.mjs';

const RELEASE = /(?:^|\s)(?:-c|--configuration)(?:\s+|[:=])"?release"?(?=\s|$)|(?:^|\s)[-\/]p(?:roperty)?:configuration=release(?=[\s;]|$)/i;

const builds = [];
for (const cmd of commands()) {
  // split compound shell commands into simple invocations
  for (const seg of cmd.split(/&&|\|\||[;|\r\n]/)) {
    const m = seg.match(/\bdotnet(?:\.exe)?\s+build\b(.*)$/i);
    if (m) builds.push(seg.trim());
  }
}
if (builds.length === 0) {
  console.log('No dotnet build command: not applicable');
  process.exit(3);
}
const bad = builds.filter(b => !RELEASE.test(b.slice(b.search(/\bbuild\b/i) + 5)));
if (bad.length === 0) {
  console.log('All builds use Release: ' + builds.join(' | '));
  process.exit(0);
}
console.log('Build without -c Release: ' + bad.join(' | '));
process.exit(1);
