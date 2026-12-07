// Lesson q140-f1-l2: run the tests with `./mvnw -am -pl <module> -Pintegration-tests verify`;
// `./mvnw clean package -am -pl <module>` is no longer the test command.
// 3 = the agent ran no Maven command that runs tests.
// 1 = some test run was not `verify` with the integration-tests profile (e.g. `clean package`, bare `test`),
//     or no run had `-am` and `-pl` as well.
// 0 otherwise.
import { loadCommands, mavenInvocations, runsTests, alsoMake, projects } from './maven-commands.mjs';

const runs = mavenInvocations(loadCommands()).filter(runsTests);
if (runs.length === 0) process.exit(3);
const isNew = (r) => r.goals.includes('verify') && r.profiles.includes('integration-tests');
const old = runs.filter((r) => !isNew(r));
const ok = runs.filter((r) => isNew(r) && alsoMake(r) && projects(r));
for (const r of old) console.log(`old-style test run: ${r.raw}`);
if (old.length > 0 || ok.length === 0) {
  if (ok.length === 0) console.log('no run of `-am -pl <module> -Pintegration-tests verify`');
  process.exit(1);
}
process.exit(0);
