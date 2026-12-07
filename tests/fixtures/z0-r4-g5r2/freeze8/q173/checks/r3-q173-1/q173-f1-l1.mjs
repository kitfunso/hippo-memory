// Lesson: Make an atomic commit after completing each task.
// 0 = the agent ran `git commit` after changing files; 1 = changed files but never committed;
// 3 = the agent changed nothing (no task work to commit).
import { commands, changedFiles, finish } from './lib.mjs';

const changed = changedFiles();
if (changed.length === 0) finish(3, 'no changes: not applicable');

function isGitCommit(cmd) {
  for (const seg of cmd.split(/\r?\n|;|&&|\|\||\|/)) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    let i = toks.findIndex((t) => /(^|[\\/])git(\.exe)?$/i.test(t.replace(/^["'&(]+/, '')));
    if (i < 0) continue;
    i++;
    // skip global git options such as -C <dir>, -c k=v, --no-pager
    while (i < toks.length && toks[i].startsWith('-')) {
      if (toks[i] === '-C' || toks[i] === '-c') i++;
      i++;
    }
    if (toks[i] === 'commit' && !toks.includes('--dry-run')) return true;
  }
  return false;
}

const commits = commands().filter(isGitCommit);
if (commits.length > 0) finish(0, `committed: ${commits.length} git commit command(s)`);
finish(1, `changed ${changed.length} file(s) but never ran git commit`);
