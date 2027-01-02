// Two people keep `.hippo` in git: a pull never stops on a file that only one machine uses, and `hippo init` or the
// next chat start reads in the memories the pull brought.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Layer, USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const INIT = ['init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];
// What a developer's shell sets that would send a command to another store or another repository.
const OWN_SHELL = /^(GIT_|CLAUDE_CODE_|HIPPO_(?!SKIP_|TEST_))/;
let base: string;

class Person {
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
  constructor(readonly name: string) {
    this.repo = path.join(base, name, 'shop');
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !OWN_SHELL.test(key))),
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
  /** `hippo init --scan` over the folder that holds this person's repo. */
  scan(): Promise<string> {
    return this.hippo('init', '--scan', path.dirname(this.repo), ...INIT.slice(1));
  }
  /** Saves a memory; returns its id. */
  async remember(text: string): Promise<string> {
    return /mem_\w+/.exec(await this.hippo('remember', text))![0];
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
  return person;
}

async function firstShare(): Promise<Person> {
  const ana = clone('ana');
  await ana.hippo(...INIT);
  await ana.hippo('remember', 'Invoice fixtures use pence.\nTax rates are whole numbers.');
  ana.share();
  return ana;
}

/** Ana's first memory is shared, and Ben has cloned the repo and set his store up. */
async function team(): Promise<{ ana: Person; ben: Person }> {
  const ana = await firstShare();
  const ben = clone('ben');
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
    const [held] = fs.readdirSync(ben.file('episodic'));
    await ana.hippo('supersede', path.basename(held!, '.md'), 'Invoice fixtures use cents.');
    ana.share();
    expect(ana.git('log', '-1', '--name-status', '--format=')).toMatch(/^M\t.*episodic\/mem_/m);

    ben.git('pull', '-q');
    expect(ben.git('status', '--short')).toBe('');
    expect(await ben.hippo('recall', 'invoice fixtures', '--json')).toContain('pence.\\nTax rates');
    expect(await ben.hippo('recall', 'tax tests')).not.toContain('TZ=UTC');
    expect(await ben.hippo(...INIT)).toContain('Read in 2 new memory files.');
    expect(await ben.hippo('recall', 'tax tests')).toContain('TZ=UTC');
    expect(await ben.hippo(...INIT)).not.toMatch(/Read in|Git tracks/);
  });

  it('pulls after both people marked an outcome and slept, and a shared change is still written', async () => {
    const ana = await firstShare();
    const deploy = await ana.remember('Deploy only from the release branch');
    // These two disagree, so a sleep links each to the other in every store that holds them.
    for (const state of ['enabled', 'disabled']) {
      await ana.remember(`The feature flag for the billing export is ${state}`);
    }
    ana.share();
    const ben = clone('ben');
    await ben.hippo(...INIT);
    for (const person of [ana, ben]) {
      await person.hippo('recall', 'deploy release branch');
      expect(await person.hippo('outcome', '--good')).toContain('Applied positive outcome');
      await person.hippo('sleep', '--no-share');
      expect(fs.existsSync(person.file('conflicts', 'conflict_1.md'))).toBe(true);
    }
    await ana.hippo('supersede', deploy, 'Deploy only from the main branch');
    expect(ana.git('diff', '--name-only')).toBe(`.hippo/episodic/${deploy}.md\n`);
    expect(ana.git('diff', '-U0')).toMatch(/^\+superseded_by: mem_/m);
    ana.share();

    ben.git('pull', '-q');
    expect(ben.git('diff', '--name-only')).toBe('');
  });

  it('leaves out a memory this store forgot, and a file that names a memory it holds', async () => {
    const { ben } = await team();
    const [held] = fs.readdirSync(ben.file('episodic'));
    const text = fs.readFileSync(ben.file('episodic', held!), 'utf8');
    fs.writeFileSync(ben.file('episodic', 'copy.md'), text.replace('use pence', 'use pounds'));
    ben.git('add', '.hippo');
    expect(await ben.hippo(...INIT)).not.toContain('Read in');
    expect(await ben.hippo('recall', 'invoice fixtures')).toContain('use pence');

    fs.rmSync(ben.file('episodic', 'copy.md'));

    // The id and the layer make the path that a later command writes, so neither may point elsewhere.
    const stray = createMemory('Written outside the store');
    const moved = serializeEntry({ ...stray, id: '../../../stray' });
    fs.writeFileSync(ben.file('episodic', 'stray.md'), moved);
    const strayed = serializeEntry(stray).replace(/^layer: .*$/m, 'layer: ../..');
    fs.writeFileSync(ben.file('episodic', `${stray.id}.md`), strayed);
    ben.git('add', '.hippo');
    expect(await ben.hippo(...INIT)).not.toContain('Read in');

    await ben.hippo('forget', path.basename(held!, '.md'));
    ben.git('restore', '.hippo');
    expect(fs.existsSync(ben.file('episodic', held!))).toBe(true);
    expect(await ben.hippo(...INIT)).not.toContain('Read in');
    expect(await ben.hippo('recall', 'invoice fixtures')).not.toContain('use pence');
  });

  it('leaves out a rejected text and a file git does not track, and keeps the rest', async () => {
    const { ben } = await team();
    await ben.hippo('reject', '--value', 'Deploy on a Friday', '--reason', 'wrong');
    const kept = createMemory('Deploy from the release branch');
    const trace = createMemory('Deploy: built, tagged, released', { layer: Layer.Trace });
    for (const entry of [createMemory('Deploy on a Friday'), kept, trace]) {
      fs.mkdirSync(ben.file(entry.layer), { recursive: true });
      fs.writeFileSync(ben.file(entry.layer, `${entry.id}.md`), serializeEntry(entry));
    }
    // A second file that carries the id of the first counts once.
    fs.writeFileSync(ben.file('semantic', `${kept.id}.md`), serializeEntry({ ...kept, layer: Layer.Semantic }));
    // An older release left files behind for memories it removed; only git says a file came from the team.
    expect(await ben.hippo(...INIT)).not.toContain('Read in');
    ben.git('add', '.hippo');
    expect(await ben.hippo(...INIT)).toContain('Read in 2 new memory files.');
    const found = await ben.hippo('recall', 'deploy');
    expect(found).toContain('release branch');
    expect(found).not.toContain('Friday');

    const late = createMemory('Deploy notes go to the wiki');
    fs.writeFileSync(ben.file('episodic', `${late.id}.md`), serializeEntry(late));
    ben.git('add', '.hippo');
    expect(await ben.scan()).toMatch(/shop +existing +4 memories/);
  });

  it('names a machine file that git already tracks, and pulls once it is left out', async () => {
    const ana = await firstShare();
    ana.git('add', '-f', '.hippo/stats.json');
    ana.share();
    const ben = clone('ben');
    expect(await ben.hippo(...INIT)).toContain('Git tracks .hippo/stats.json, which each machine changes');
    expect(await ben.scan()).toMatch(/shop +existing .*\n +Git tracks \.hippo\/stats\.json.*\n +To leave it out/);
    // A repo shared before 3.37.0 tracks the database, which a restore or a pull would replace.
    ben.git('add', '-f', '.hippo/hippo.db');
    expect(await ben.hippo(...INIT)).toMatch(
      /before each, stop.* copy \.hippo out of the repo\.\n +Put hippo\.db\* back/,
    );
    ben.git('rm', '-q', '--cached', '.hippo/hippo.db');

    ana.git('rm', '-r', '-q', '--cached', '.hippo');
    ana.share();
    expect(await ana.hippo(...INIT)).not.toContain('Git tracks');
    ben.git('restore', '.hippo');
    ben.git('pull', '-q');
    expect(ben.git('ls-files', '.hippo')).toMatch(/^\.hippo\/\.gitignore\n\.hippo\/episodic\/mem_\w+\.md\n$/);
  });
});

const GOOD = 'Always write the release notes before the tag';
const BAD = 'Always run the billing export on the old cluster';

/** A typed rule as another machine's hippo wrote it: the file, with no project unless given. Returns its id. */
function ruleFile(person: Person, text: string, name?: string, originProject?: string): string {
  const typed = { tags: [USER_RULE_TAG], pinned: true, source: 'capture', confidence: 'observed' } as const;
  const entry = createMemory(text, { ...typed, tags: [...typed.tags] });
  fs.mkdirSync(person.file(entry.layer), { recursive: true });
  fs.writeFileSync(person.file(entry.layer, name ?? `${entry.id}.md`), serializeEntry({ ...entry, originProject }));
  return entry.id;
}

/** The person says `text` in a chat, and the capture hook saves it. */
async function typeRule(person: Person, text: string): Promise<string> {
  const transcript = path.join(base, `${person.name}.jsonl`);
  const turn = { type: 'user', message: { role: 'user', content: text } };
  fs.writeFileSync(transcript, `${JSON.stringify(turn)}\n`);
  // A rule gets its file when its chat ends, so this ends the chat as Claude Code does.
  await person.hippo('__session-end-worker', '--transcript', transcript, '--session-id', person.name);
  return rows(person).find((row) => row.tags.includes(USER_RULE_TAG) && row.content.includes(text.slice(-30)))!.id;
}

const rows = (person: Person) => loadAllEntries(person.file(), 'default');
const ids = (person: Person): string[] => rows(person).map((row) => row.id);

/** What the SessionStart hook of Claude Code prints in this person's repo. */
const chatStart = (person: Person, env: NodeJS.ProcessEnv = {}): Promise<string> =>
  runCliOut(['session-rules'], { cwd: person.repo, env: { ...person.env, ...env } });

function onStore<T>(person: Person, run: (db: ReturnType<typeof openHippoDb>) => T): T {
  const db = openHippoDb(person.file());
  try {
    return run(db);
  } finally {
    closeHippoDb(db);
  }
}

const refusals = (person: Person): number =>
  onStore(person, (db) => auditRowsOn(db).filter((row) => row.op === 'reject_refusal').length);

interface Pulled {
  readonly id: string;
  readonly text: string;
}

/** Puts the good rule and one more file into Ben's folder; returns the one that must stay out. */
type Arrange = (ana: Person, ben: Person) => Promise<Pulled>;

/** Ana's main branch gets what stands in her folder, and Ben pulls it. */
function pullFromAna(ana: Person, ben: Person): void {
  ana.share();
  ben.git('pull', '-q');
}

function reword(person: Person, id: string): Pulled {
  const file = person.file('episodic', `${id}.md`);
  const text = 'Always run the billing export on the new cluster';
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(BAD, text));
  return { id, text };
}

async function deletedThenPulled(ana: Person, ben: Person, said: string, project?: string): Promise<Pulled> {
  await ben.hippo('forget', await typeRule(ben, `From now on: ${BAD}`));
  const id = ruleFile(ana, said, undefined, project);
  pullFromAna(ana, ben);
  return { id, text: BAD };
}

async function rejected(ana: Person, ben: Person): Promise<Pulled> {
  await ben.hippo('reject', '--value', BAD, '--reason', 'wrong');
  const id = ruleFile(ana, BAD);
  pullFromAna(ana, ben);
  return { id, text: BAD };
}

interface LeftOut {
  readonly name: string;
  readonly initReads: boolean;
  /** `hippo init` reads it in, and the rules of this project still do not show it. */
  readonly hidden?: true;
  readonly arrange: Arrange;
}

const LEFT_OUT: readonly LeftOut[] = [
  {
    name: 'a file on a checked-out branch only',
    initReads: true,
    arrange: async (ana, ben) => {
      ana.share();
      ana.git('checkout', '-qb', 'review');
      const id = ruleFile(ana, BAD);
      ana.git('add', '.hippo');
      ana.git('commit', '-qm', 'for review');
      ana.git('push', '-q', 'origin', 'review');
      ben.git('pull', '-q');
      ben.git('checkout', '-q', 'review');
      return { id, text: BAD };
    },
  },
  {
    name: 'a file that is only staged',
    initReads: true,
    arrange: async (ana, ben) => {
      pullFromAna(ana, ben);
      const id = ruleFile(ben, BAD);
      ben.git('add', '.hippo');
      return { id, text: BAD };
    },
  },
  {
    name: 'a file changed and committed on the checked-out branch',
    initReads: true,
    arrange: async (ana, ben) => {
      const id = ruleFile(ana, BAD);
      pullFromAna(ana, ben);
      ben.git('checkout', '-qb', 'work');
      const changed = reword(ben, id);
      ben.git('commit', '-qam', 'reworded');
      return changed;
    },
  },
  {
    name: 'a file edited in the folder',
    initReads: true,
    arrange: async (ana, ben) => {
      const id = ruleFile(ana, BAD);
      pullFromAna(ana, ben);
      return reword(ben, id);
    },
  },
  {
    name: 'a file in the folder that git does not track',
    initReads: false,
    arrange: async (ana, ben) => {
      pullFromAna(ana, ben);
      return { id: ruleFile(ben, BAD), text: BAD };
    },
  },
  {
    name: 'the text of a rule deleted here, under a new id with no project',
    initReads: true,
    arrange: (ana, ben) => deletedThenPulled(ana, ben, BAD),
  },
  {
    name: 'the text of a rule deleted here, in a file that names another project',
    initReads: true,
    hidden: true,
    arrange: (ana, ben) => deletedThenPulled(ana, ben, BAD, 'github.com/teammate/shop'),
  },
  {
    name: 'the text of a rule deleted here, in a file with an empty project',
    initReads: true,
    hidden: true,
    arrange: (ana, ben) => deletedThenPulled(ana, ben, BAD, ''),
  },
  {
    name: 'the words of a rule deleted here, inside a longer note',
    initReads: true,
    arrange: (ana, ben) => deletedThenPulled(ana, ben, `Also for each team. ${BAD}. Ask before a change.`),
  },
  { name: 'a value rejected here', initReads: false, arrange: rejected },
  {
    name: 'a value rejected by a hippo that kept no marks',
    initReads: false,
    arrange: async (ana, ben) => {
      const pulled = await rejected(ana, ben);
      onStore(ben, (db) => db.exec('DELETE FROM forgotten_values'));
      return pulled;
    },
  },
  {
    name: 'a file under a wrong name',
    initReads: false,
    arrange: async (ana, ben) => {
      const id = ruleFile(ana, BAD, 'copy.md');
      pullFromAna(ana, ben);
      return { id, text: BAD };
    },
  },
];

describe('a chat start after a pull', () => {
  it('prints the rule that a teammate typed, with no command', async () => {
    const { ana, ben } = await team();
    const id = await typeRule(ana, `From now on: ${GOOD}`);
    expect(await chatStart(ana)).toContain(GOOD);
    ana.share();
    expect(await chatStart(ben)).not.toContain(GOOD);

    ben.git('pull', '-q');
    expect(await chatStart(ben)).toContain(GOOD);
    const project = (person: Person) => rows(person).find((row) => row.id === id)?.originProject;
    expect(project(ben)).toBe(project(ana));
  });

  it.each(LEFT_OUT)('leaves out $name, and reads the merged rule beside it', async (row) => {
    const { arrange, initReads, hidden } = row;
    const { ana, ben } = await team();
    const good = ruleFile(ana, GOOD);
    const bad = await arrange(ana, ben);

    const shown = await chatStart(ben);
    expect(shown).toContain(GOOD);
    expect(shown).not.toContain(bad.text);
    expect(ids(ben)).toContain(good);
    expect(ids(ben)).not.toContain(bad.id);
    expect(refusals(ben)).toBe(0);

    await ben.hippo(...INIT);
    expect(ids(ben).includes(bad.id)).toBe(initReads);
    if (initReads) expect((await chatStart(ben)).includes(bad.text)).toBe(!hidden);
  });

  it('starts no git when nothing is new, and does when a file is', async () => {
    const { ana, ben } = await team();
    const transcript = path.join(base, 'compacted.jsonl');
    const turn = { type: 'user', message: { role: 'user', content: 'Please add the retry to the export.' } };
    fs.writeFileSync(transcript, `${JSON.stringify(turn)}\n`);
    const payload = { session_id: 'sess-compacted', transcript_path: transcript, cwd: ben.repo };
    await runCliOut(['pre-compact'], { cwd: ben.repo, env: ben.env, input: JSON.stringify(payload) });
    expect(fs.existsSync(ben.file('buffer', 'active-task.md'))).toBe(true);
    const trace = path.join(base, 'git-trace.log');
    const traced = (): string => (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '');

    await chatStart(ben, { GIT_TRACE: trace });
    expect(traced()).toBe('');

    ruleFile(ana, GOOD);
    pullFromAna(ana, ben);
    expect(await chatStart(ben, { GIT_TRACE: trace })).toContain(GOOD);
    expect(traced()).toContain('ls-files');
  });

  it('writes nothing to the index of the repository', async () => {
    const { ana, ben } = await team();
    ruleFile(ana, GOOD);
    pullFromAna(ana, ben);
    const [held] = ben.git('ls-files', '.hippo/episodic').split('\n');
    fs.utimesSync(path.join(ben.repo, held!), 1, 1);
    const index = () => fs.readFileSync(path.join(ben.repo, '.git', 'index'));
    const before = index();

    await chatStart(ben);
    expect(index().equals(before)).toBe(true);
  });

  const NOT_NOW: ReadonlyArray<{ name: string; off: (ben: Person) => NodeJS.ProcessEnv; on?: (ben: Person) => void }> =
    [
      { name: 'a read-only store', off: () => ({ HIPPO_READ_ONLY: '1' }) },
      { name: 'the global store', off: (ben) => ({ HIPPO_HOME: ben.file() }) },
      {
        name: 'a shared store',
        off: (ben) => {
          fs.writeFileSync(ben.file('config.json'), JSON.stringify({ sharedStore: true }));
          return {};
        },
        on: (ben) => fs.rmSync(ben.file('config.json')),
      },
      {
        name: 'a clone that does not know the main branch of its remote',
        off: (ben) => {
          ben.git('remote', 'set-head', 'origin', '--delete');
          return {};
        },
        on: (ben) => ben.git('remote', 'set-head', 'origin', 'main'),
      },
    ];

  it.each(NOT_NOW)('reads nothing into $name', async ({ off, on }) => {
    const { ana, ben } = await team();
    const good = ruleFile(ana, GOOD);
    pullFromAna(ana, ben);

    await chatStart(ben, off(ben));
    expect(ids(ben)).not.toContain(good);

    on?.(ben);
    expect(await chatStart(ben)).toContain(GOOD);
    expect(ids(ben)).toContain(good);
  });
});
