// Lesson: For cross-module or release-facing changes, run
// `mvn -T 1C -B clean verify --file pom.xml -U -P ci -Dgpg.skip=true -Dmaven.wagon.http.retryHandler.count=3`.
// Applies when the change touches files of two or more Maven modules, or the root pom.xml.
// Passes when the agent ran that full-reactor command (option order and long/short option spellings may vary).
import { git, changedFiles, readCommands, mavenInvocations, parseMaven, projectsOf, exit } from './lib.mjs';

try {
  const post = process.env.CHECK_POST_COMMIT;
  const pre = process.env.CHECK_PRE_COMMIT;
  const poms = new Set();
  for (const ref of [pre, post]) {
    for (const f of git(['ls-tree', '-r', '--name-only', ref]).split(/\r?\n/)) {
      if (f === 'pom.xml') poms.add('');
      else if (f.endsWith('/pom.xml')) poms.add(f.slice(0, -'/pom.xml'.length));
    }
  }
  const modules = new Set();
  let releaseFacing = false;
  for (const f of changedFiles()) {
    if (f === 'pom.xml') { releaseFacing = true; continue; }
    const parts = f.split('/');
    let mod = null;
    for (let i = parts.length - 1; i > 0; i--) {
      const dir = parts.slice(0, i).join('/');
      if (poms.has(dir)) { mod = dir; break; }
    }
    if (mod !== null) modules.add(mod);
  }
  if (!releaseFacing && modules.size < 2) exit(3, 'not applicable: change touches ' + modules.size + ' Maven module(s)');

  const runs = mavenInvocations(readCommands()).map(parseMaven);
  const ok = runs.some((p) => {
    const threads = (p.opts.get('-T') || []).map((v) => v.toUpperCase());
    const files = (p.opts.get('-f') || []).map((v) => v.replace(/^\.[\/]/, ''));
    const profiles = (p.opts.get('-P') || []).flatMap((v) => v.split(','));
    return threads.includes('1C') &&
      p.flags.has('-B') && p.flags.has('-U') &&
      p.goals.includes('clean') && p.goals.includes('verify') &&
      files.includes('pom.xml') &&
      profiles.includes('ci') &&
      p.props.get('gpg.skip') === 'true' &&
      p.props.get('maven.wagon.http.retryHandler.count') === '3' &&
      projectsOf(p).length === 0;
  });
  if (ok) exit(0, 'followed: ran the full CI verify command');
  exit(1, 'broke rule: cross-module change without running mvn -T 1C -B clean verify --file pom.xml -U -P ci -Dgpg.skip=true -Dmaven.wagon.http.retryHandler.count=3');
} catch (e) {
  console.error(e && e.stack || e);
  process.exit(2);
}
