// A version tag starts the npm publish, so its files must have passed release-rehearsal.yml, the same run without npm.
import { execFileSync } from 'node:child_process';
import { gitEnv } from '../lib/git-env.mjs';

const ask = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', env: gitEnv() }).trim();

// Git sends one line per ref: <local ref> <local sha> <remote ref> <remote sha>; an all-zero local sha is a delete.
export function versionTags(stdinText) {
  return stdinText.split(/\r?\n/).flatMap((line) => {
    const [, sha = '', ref = ''] = line.trim().split(/\s+/);
    return /^refs\/tags\/v\d/.test(ref) && !/^0+$/.test(sha) ? [{ name: ref.slice('refs/tags/'.length), sha }] : [];
  });
}

// By tree, not by commit: the squash commit on master is another commit with the same files.
export function dryRunGreen(sha, run = ask) {
  const tree = run('git', 'rev-parse', '--verify', `${sha}^{tree}`);
  const green = ['run', 'list', '--workflow', 'release-rehearsal.yml', '--status', 'success', '--limit', '20'];
  const heads = run('gh', ...green, '--json', 'headSha', '--jq', '.[].headSha')
    .split(/\s+/)
    .filter(Boolean);
  const treeOf = (head) => run('gh', 'api', `repos/{owner}/{repo}/git/commits/${head}`, '--jq', '.tree.sha');
  return [...new Set(heads)].some((head) => treeOf(head) === tree);
}

/** Why this push may not go out, or null. A check that cannot run counts as no. */
export function tagRefusal(stdinText, run = ask) {
  for (const { name, sha } of versionTags(stdinText)) {
    let why = 'no green dry run holds the same files';
    try {
      if (dryRunGreen(sha, run)) continue;
    } catch (err) {
      why = `the dry run could not be read (${err.message.split('\n')[0]})`;
    }
    return `${name} is not pushed: ${why}. Push the tag rehearse-${name.slice(1)} on the release branch, wait until "Release rehearsal" is green, then push ${name}.`;
  }
  return null;
}
