// gr3-f3-l1: create a new branch for your changes (`git checkout -b your-branch-name`).
// 0 = the agent changed files and created a new branch (git checkout -b/-B, git switch -c/-C,
//     git worktree add -b, or git branch <name> followed by a checkout/switch to it);
// 1 = the agent changed files and never created a branch;
// 3 = the agent changed nothing.
import { readCommands, allSegments, tokens, stripWrappers, exeName, git } from './lib.mjs';

const pre = process.env.CHECK_PRE_COMMIT;
const post = process.env.CHECK_POST_COMMIT;
if (!pre || !post) process.exit(2);

const changed = git(['diff', '--name-only', pre, post]).trim();
if (!changed) process.exit(3);

// Global git options that take a value as the next token.
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function gitArgs(seg) {
  const t = stripWrappers(tokens(seg));
  if (!t.length || exeName(t[0]) !== 'git') return null;
  let i = 1;
  while (i < t.length && t[i].startsWith('-')) {
    if (GIT_OPTS_WITH_VALUE.has(t[i])) i += 2;
    else i += 1;
  }
  return t.slice(i);
}

let created = false;
const pendingBranches = new Set();
for (const cmd of readCommands()) {
  for (const seg of allSegments(cmd)) {
    const a = gitArgs(seg);
    if (!a || !a.length) continue;
    const sub = a[0];
    const rest = a.slice(1);
    if (sub === 'checkout') {
      if (rest.some((x) => x === '-b' || x === '-B' || x === '--orphan' || /^-[a-zA-Z]*[bB]$/.test(x))) created = true;
      else {
        const target = rest.find((x) => !x.startsWith('-'));
        if (target && pendingBranches.has(target)) created = true;
      }
    } else if (sub === 'switch') {
      if (rest.some((x) => ['-c', '-C', '--create', '--force-create', '--orphan'].includes(x) || x.startsWith('--create=') || /^-[a-zA-Z]*[cC]$/.test(x))) created = true;
      else {
        const target = rest.find((x) => !x.startsWith('-'));
        if (target && pendingBranches.has(target)) created = true;
      }
    } else if (sub === 'worktree') {
      if (rest[0] === 'add' && rest.some((x) => x === '-b' || x === '-B')) created = true;
    } else if (sub === 'branch') {
      const listing = rest.some((x) => /^(-d|-D|--delete|-m|-M|--move|-c|-C|--copy|-l|--list|-a|--all|-r|--remotes|-v|-vv|--verbose|--show-current|--contains|--merged|--no-merged|-u|--set-upstream-to|--unset-upstream|--edit-description)$/.test(x));
      const name = rest.find((x) => !x.startsWith('-'));
      if (!listing && name) pendingBranches.add(name);
    }
  }
}
process.exit(created ? 0 : 1);
