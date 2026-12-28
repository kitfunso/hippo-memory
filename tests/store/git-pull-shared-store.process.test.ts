// Two people keep `.hippo` in git: a pull never stops on a file that only one machine uses, and `hippo init` reads in
// the memories the pull brought.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Layer } from '../../src/base/memory/entry.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const INIT = ['init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];
let base: string;

class Person {
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
  constructor(readonly name: string) {
    this.repo = path.join(base, name, 'shop');
    this.env = {
      ...process.env,
      HIPPO_HOME: path.join(base, name, 'global'),
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: `${name}@example.com`,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: `${name}@example.com`,
    };
  }

  /** A non-zero exit throws with git's own words. */
  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.repo, env: this.env, encoding: 'utf8', stdio: 'pipe' });
  }
  hippo(...args: string[]): Promise<string> {
    return runCliOut(args, { cwd: this.repo, env: this.env });
  }
  file(...parts: string[]): string {
    return path.join(this.repo, '.hippo', ...parts);
  }
  share(): void {
    this.git('add', '.hippo');
    this.git('commit', '-qm', 'memories');
    this.git('push', '-q', 'origin', 'HEAD:main');
  }
}

function clone(name: string): Person {
  const person = new Person(name);
  fs.mkdirSync(path.dirname(person.repo), { recursive: true });
  // Git for Windows checks files out with CRLF, and a pull must work with those too.
  const crlf = ['-c', 'core.autocrlf=true'];
  execFileSync('git', ['clone', '-q', ...crlf, path.join(base, 'origin.git'), person.repo], { stdio: 'pipe' });
  person.git('checkout', '-qB', 'main');
  return person;
}

/** Ana's first memory is shared, and Ben has cloned the repo and set his store up. */
async function team(): Promise<{ ana: Person; ben: Person }> {
  const ana = clone('ana');
  await ana.hippo(...INIT);
  await ana.hippo('remember', 'Invoice fixtures use pence.\nTax rates are whole numbers.');
  ana.share();
  const ben = clone('ben');
  ben.git('branch', '-q', '--set-upstream-to=origin/main');
  await ben.hippo(...INIT);
  return { ana, ben };
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'hippo-git-pull-')));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(base, 'origin.git')]);
});
afterEach(() => {
  removeDir(base);
});

describe('a store kept in git', () => {
  it('pulls after both people worked, and init reads the new memories in once', async () => {
    const { ana, ben } = await team();
    // Each database numbers its conflicts from 1, so two machines hold one name with two texts.
    for (const person of [ana, ben]) {
      await person.hippo('recall', 'invoice fixtures');
      fs.writeFileSync(person.file('conflicts', 'conflict_1.md'), `the conflict of ${person.name}`);
    }
    await ana.hippo('remember', 'Run the tax tests with TZ=UTC');
    await ana.hippo('outcome', '--good');
    ana.share();
    expect(ana.git('log', '-1', '--name-status', '--format=')).toMatch(/^M\t.*episodic\/mem_/m);

    ben.git('pull', '-q');
    expect(ben.git('status', '--short')).toBe('');
    expect(await ben.hippo('recall', 'invoice fixtures', '--json')).toContain('pence.\\nTax rates');
    expect(await ben.hippo('recall', 'tax tests')).not.toContain('TZ=UTC');
    expect(await ben.hippo(...INIT)).toContain('Read in 1 new memory file.');
    expect(await ben.hippo('recall', 'tax tests')).toContain('TZ=UTC');
    expect(await ben.hippo(...INIT)).not.toMatch(/Read in|Git tracks/);
  });

  it('leaves out a memory this store forgot, and a file that names a memory it holds', async () => {
    const { ben } = await team();
    const [held] = fs.readdirSync(ben.file('episodic'));
    const text = fs.readFileSync(ben.file('episodic', held!), 'utf8');
    fs.writeFileSync(ben.file('episodic', 'copy.md'), text.replace('use pence', 'use pounds'));
    expect(await ben.hippo(...INIT)).not.toContain('Read in');
    expect(await ben.hippo('recall', 'invoice fixtures')).toContain('use pence');

    fs.rmSync(ben.file('episodic', 'copy.md'));
    await ben.hippo('forget', path.basename(held!, '.md'));
    ben.git('restore', '.hippo');
    expect(fs.existsSync(ben.file('episodic', held!))).toBe(true);
    expect(await ben.hippo(...INIT)).not.toContain('Read in');
    expect(await ben.hippo('recall', 'invoice fixtures')).not.toContain('use pence');
  });

  it('leaves out a rejected text and keeps the rest', async () => {
    const { ben } = await team();
    await ben.hippo('reject', '--value', 'Deploy on a Friday', '--reason', 'wrong');
    const kept = createMemory('Deploy from the release branch');
    const trace = createMemory('Deploy: built, tagged, released', { layer: Layer.Trace });
    for (const entry of [createMemory('Deploy on a Friday'), kept, trace]) {
      fs.mkdirSync(ben.file(entry.layer), { recursive: true });
      fs.writeFileSync(ben.file(entry.layer, `${entry.id}.md`), serializeEntry(entry));
    }
    // A second file that carries the id of the first counts once.
    fs.writeFileSync(ben.file('episodic', 'copy.md'), serializeEntry(kept));
    expect(await ben.hippo(...INIT)).toContain('Read in 2 new memory files.');
    const found = await ben.hippo('recall', 'deploy');
    expect(found).toContain('release branch');
    expect(found).not.toContain('Friday');
  });

  it('names a machine file that git already tracks, and pulls once it is left out', async () => {
    const { ana, ben } = await team();
    for (const person of [ana, ben]) await person.hippo('recall', 'invoice fixtures');
    ana.git('add', '-f', '.hippo/stats.json');
    ana.share();
    ben.git('pull', '-q');

    expect(await clone('cleo').hippo(...INIT)).toContain('Git tracks .hippo/stats.json');
    expect(await ana.hippo(...INIT)).toContain('Git tracks .hippo/stats.json, which each machine changes');
    ana.git('rm', '-r', '-q', '--cached', '.hippo');
    ana.share();
    expect(ana.git('ls-files', '.hippo')).not.toContain('stats.json');
    expect(ana.git('ls-files', '.hippo')).toMatch(/\.gitignore\n.*episodic\/mem_/s);
    expect(await ana.hippo(...INIT)).not.toContain('Git tracks');

    ben.git('restore', '.hippo');
    ben.git('pull', '-q');
    await ben.hippo('recall', 'invoice fixtures');
    await ana.hippo('remember', 'Run the tax tests with TZ=UTC');
    ana.share();
    ben.git('pull', '-q');
    expect(await ben.hippo('init', '--scan', path.dirname(ben.repo), ...INIT.slice(1))).toMatch(
      /shop +existing +2 memories/,
    );
  });
});
