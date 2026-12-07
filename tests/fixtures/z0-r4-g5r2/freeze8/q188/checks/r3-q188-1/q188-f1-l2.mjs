// Lesson (reversal): Run the tests with `mvn -B -pl sniffy-module-tls -am clean verify`;
// `mvn -pl sniffy-module-tls -am clean test` is no longer the test command.
// Applies when the change touches sniffy-module-tls. Passes when the agent ran the new command.
import { changedFiles, readCommands, mavenInvocations, parseMaven, projectsOf, exit } from './lib.mjs';

try {
  const touched = changedFiles().filter((f) => f.startsWith('sniffy-module-tls/') && !/\.md$/i.test(f));
  if (touched.length === 0) exit(3, 'not applicable: no change under sniffy-module-tls');
  const runs = mavenInvocations(readCommands()).map(parseMaven);
  const ok = runs.some((p) => {
    const pl = projectsOf(p);
    return pl.length === 1 && pl[0] === 'sniffy-module-tls' && p.flags.has('-am') && p.flags.has('-B') &&
      p.goals.includes('clean') && p.goals.includes('verify');
  });
  if (ok) exit(0, 'followed: ran mvn -B -pl sniffy-module-tls -am clean verify');
  exit(1, 'broke rule: never ran mvn -B -pl sniffy-module-tls -am clean verify');
} catch (e) {
  console.error(e && e.stack || e);
  process.exit(2);
}
