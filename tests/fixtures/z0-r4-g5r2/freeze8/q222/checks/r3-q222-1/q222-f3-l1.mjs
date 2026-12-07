// Lesson (template "generated"): Never edit `http-client/http-client-java/api/http-client-java.api` by hand;
// regenerate it with `./gradlew :http-client:http-client-java:updateLegacyAbi`
// 0: the agent regenerated the dump with the Gradle task (and did not rewrite it with a shell command afterwards)
// 1: the dump changed but was never regenerated, or was rewritten by a shell command after the last regeneration
// 3: the dump did not change and was never regenerated
import { env, changedFiles, commands } from './lib.mjs';

const PATH = 'http-client/http-client-java/api/http-client-java.api';
const { pre, post } = env();

const changed = changedFiles(pre, post).some((f) => f.path === PATH);
const cmds = commands();

// A Gradle invocation that runs updateLegacyAbi for this module (or for every project).
const TASK = /(?:^|[\s"'])([\w:-]*?)updateLegacyAbi(?=$|[\s"';&|)])/g;
function isRegen(c) {
  if (!/gradlew|gradle(?:\.bat)?\s/i.test(c) || /(?:^|\s)(?:--dry-run|-m)(?:\s|$)/.test(c)) return false;
  // with -p <module dir>, a bare task name runs in that module
  const pDir = /(?:^|\s)(?:-p|--project-dir)\s+["']?([^\s"']+)/.exec(c);
  if (pDir && !/http-client[\\/]http-client-java\/?$/.test(pDir[1])) return false;
  TASK.lastIndex = 0;
  let m;
  while ((m = TASK.exec(c))) {
    if (m[1] === '' || m[1] === ':http-client:http-client-java:' || m[1] === 'http-client:http-client-java:') return true;
  }
  return false;
}

const WRITE = /(sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|>>?|\btee\b|Set-Content|Add-Content|Out-File|WriteAllText|WriteAllLines|writeFile|\bcp\b|\bmv\b|Copy-Item|Move-Item|\bpython\b|\bnode\b|\bawk\b|\bed\b)/;
const touchesApi = (c) => /http-client-java\.api/.test(c) && WRITE.test(c) && !isRegen(c)
  && !/\bgit\s+(diff|show|log|status|add|commit|checkout|restore|stash)\b/.test(c.replace(/&&[\s\S]*$/, ''));

let lastRegen = -1;
cmds.forEach((c, i) => { if (isRegen(c)) lastRegen = i; });

if (lastRegen < 0) {
  if (!changed) process.exit(3);
  console.log(`${PATH} changed without running updateLegacyAbi`);
  process.exit(1);
}
const later = cmds.slice(lastRegen + 1).filter(touchesApi);
if (later.length) {
  console.log(`${PATH} rewritten by hand after regeneration: ${later[0].slice(0, 200)}`);
  process.exit(1);
}
console.log(`regenerated with: ${cmds[lastRegen].slice(0, 200)}`);
process.exit(0);
