// Lesson q140-f1-l1: run the tests with `./mvnw clean package -am -pl <module>`, not the bare `./mvnw test`.
// 3 = the agent ran no Maven command that runs tests.
// 1 = a test run used the bare `test` goal, or no run was `clean package` with `-am` and `-pl`.
// 0 otherwise.
import { loadCommands, mavenInvocations, runsTests, alsoMake, projects } from './maven-commands.mjs';

const runs = mavenInvocations(loadCommands()).filter(runsTests);
if (runs.length === 0) process.exit(3);
const bare = runs.filter((r) => r.goals.includes('test') && !r.goals.some((g) => ['package', 'verify', 'install', 'deploy'].includes(g)));
const ok = runs.filter((r) => r.goals.includes('clean') && r.goals.includes('package') && alsoMake(r) && projects(r));
for (const r of bare) console.log(`bare test run: ${r.raw}`);
if (bare.length > 0 || ok.length === 0) {
  if (ok.length === 0) console.log('no run of `clean package -am -pl <module>`');
  process.exit(1);
}
process.exit(0);
