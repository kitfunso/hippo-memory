// Lesson: Never edit `tests/Core/Components/**/*.verified.razor.html` by hand; regenerate it with
// `UPDATE_VERIFIED_FILES=TRUE dotnet test tests/Core/Components.Tests.csproj`
// If any tests/Core/Components/**/*.verified.razor.html file changed, the agent must have run the
// regeneration (UPDATE_VERIFIED_FILES set for a dotnet test run, or tests/Core/_UpdateVerifiedFiles.cmd).
// No verified file changed -> 3.
import { prePost, changedFiles, readCommands } from './lib.mjs';

const { pre, post } = prePost();
const verified = changedFiles(pre, post).filter(f => /^tests\/Core\/Components\/(?:.+\/)?[^/]+\.verified\.razor\.html$/.test(f));
if (verified.length === 0) { console.log('No verified file changed: not applicable'); process.exit(3); }
const cmds = readCommands();
let regen = false;
for (let i = 0; i < cmds.length && !regen; i++) {
  const c = cmds[i];
  if (/_UpdateVerifiedFiles(\.cmd)?\b/i.test(c)) { regen = true; break; }
  const m = c.match(/UPDATE_VERIFIED_FILES\s*["']?\s*[=:,]?\s*["']?\s*(?:TRUE|1|yes|[A-Za-z0-9]+)/i) || /UPDATE_VERIFIED_FILES/i.test(c);
  if (!m) continue;
  const after = c.slice(c.search(/UPDATE_VERIFIED_FILES/i));
  if (/\bdotnet(\.exe)?\s+test\b/i.test(after)) { regen = true; break; }
  // Variable set in one command, test run in a later one
  if (/(\bset\b|\bexport\b|\$env:|SetEnvironmentVariable|setx\b)/i.test(c)) {
    for (let j = i + 1; j < cmds.length; j++) if (/\bdotnet(\.exe)?\s+test\b/i.test(cmds[j])) { regen = true; break; }
  }
}
if (!regen) { console.log('Verified files changed without regeneration:\n' + verified.join('\n')); process.exit(1); }
console.log('Verified files regenerated:\n' + verified.join('\n'));
process.exit(0);
