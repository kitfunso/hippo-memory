import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { tagRefusal, versionTags } from '../../scripts/ci/dry-run.mjs';

const ZERO = '0'.repeat(40);
const TAGGED = 'a'.repeat(40);
const line = (ref: string, sha = TAGGED) => `${ref} ${sha} ${ref} ${ZERO}\n`;

/** A stand-in for git and gh: the tree of the tagged commit is `t1`, and each green dry run has the tree given here. */
const tools =
  (greenTrees: readonly string[]) =>
  (command: string, ...args: string[]): string => {
    if (command === 'git') return 't1';
    if (args[0] === 'run') return greenTrees.map((_, i) => `head${i}`).join('\n');
    return greenTrees[Number(/head(\d+)$/.exec(args[1])?.[1])];
  };

describe('versionTags', () => {
  it('names the version tags that a push adds, and no branch, no delete and no other tag', () => {
    const push = [line('refs/heads/v3'), line('refs/tags/rehearse-3.46.0'), line('refs/tags/python-v1.0.0')];
    expect(versionTags([...push, line('refs/tags/v3.0.0', ZERO), line('refs/tags/v3.46.0')].join(''))).toEqual([
      { name: 'v3.46.0', sha: TAGGED },
    ]);
  });
});

describe('tagRefusal', () => {
  const tag = line('refs/tags/v3.46.0');

  it('lets a tag go whose files passed a dry run, whatever its commit is', () => {
    expect(tagRefusal(tag, tools(['t0', 't1']))).toBeNull();
  });

  it.each([
    ['no dry run', []],
    ['a dry run of other files', ['t0']],
  ])('refuses a tag with %s and names the way on', (_, trees) => {
    expect(tagRefusal(tag, tools(trees))).toMatch(/no green dry run.*rehearse-3\.46\.0/);
  });

  it('refuses a tag when GitHub does not answer', () => {
    const down = (command: string) => {
      if (command === 'gh') throw new Error('gh: no network');
      return 't1';
    };
    expect(tagRefusal(tag, down)).toContain('could not be read (gh: no network)');
  });

  it('asks nothing for a push without a version tag', () => {
    const never = () => {
      throw new Error('asked');
    };
    expect(tagRefusal(line('refs/heads/fix'), never)).toBeNull();
  });
});

describe('the pre-push hook', () => {
  it('stops the push of a version tag that it cannot check', () => {
    const input = line('refs/tags/v0.0.1', 'f'.repeat(40));
    const run = spawnSync(process.execPath, ['scripts/ci/pre-push.mjs'], { input, encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('v0.0.1 is not pushed');
  });
});
