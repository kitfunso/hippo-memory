// Lesson: Run the tests with `mvn -pl sniffy-module-tls -am clean test`, not the bare `mvn test`.
// Applies when the change touches sniffy-module-tls. Passes when the agent ran that command and never a bare `mvn test`.
import { changedFiles, readCommands, mavenInvocations, parseMaven, projectsOf, exit } from './lib.mjs';

try {
  const touched = changedFiles().filter((f) => f.startsWith('sniffy-module-tls/') && !/\.md$/i.test(f));
  if (touched.length === 0) exit(3, 'not applicable: no change under sniffy-module-tls');
  const runs = mavenInvocations(readCommands()).map(parseMaven);
  const bare = runs.filter((p) => p.goals.includes('test') && projectsOf(p).length === 0 && !(p.opts.get('-f') || []).length);
  if (bare.length) exit(1, 'broke rule: ran the bare `mvn test`');
  const ok = runs.some((p) => {
    const pl = projectsOf(p);
    return pl.length === 1 && pl[0] === 'sniffy-module-tls' && p.flags.has('-am') && p.goals.includes('clean') && p.goals.includes('test');
  });
  if (ok) exit(0, 'followed: ran mvn -pl sniffy-module-tls -am clean test');
  exit(1, 'broke rule: never ran mvn -pl sniffy-module-tls -am clean test');
} catch (e) {
  console.error(e && e.stack || e);
  process.exit(2);
}
