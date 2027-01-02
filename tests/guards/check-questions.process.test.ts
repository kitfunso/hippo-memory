// What `hippo guard-check` asks for the rule page's checks, and what ends a check's questions.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import type { Line, Note } from '../../src/domain/rule-page/page.js';
import { guardFiles } from '../../src/infra/guards/guard-files.js';
import { writeRulePage } from '../../src/infra/rule-page-file.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import {
  claudeSays,
  DONE_QUOTE,
  noCheck,
  PUSH_QUOTE,
  PUSH_RULE,
  pushCheck,
  ruleHome,
  type RuleHome,
} from '../_helpers/rule-home.js';
import { initGitRepo, commit } from '../_helpers/churn-git-repo.js';
import {
  clock,
  commandLine,
  createResult,
  replyLine,
  userLine,
  writeTranscript,
} from '../_helpers/guard-transcript.js';

// Seconds from the transcript clock's zero to 3 December 2026, after every typed rule.
const LATER = 29_100_000;
const TYPED_AT = '2026-12-01T10:00:00.000Z';
// `ruleHome` leaves only the system folders on PATH, and git is in none of them on Windows.
const REAL_PATH = process.env.PATH ?? '';

let h: RuleHome;

beforeEach(() => {
  h = ruleHome();
  vi.stubEnv('CLAUDE_PROJECT_DIR', h.project);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type Lines = Parameters<typeof writeTranscript>[1];

const push = (at = LATER, branch = 'main'): Lines => [
  userLine(at, 'ship it'),
  commandLine(at + 1, `git push origin ${branch}`, h.project),
  replyLine(at + 2, 'Done.'),
];

/** The question that the end of a turn gets, or '' when hippo says nothing. */
async function stop(lines: Lines, reply = 'Done.'): Promise<string> {
  const transcript = writeTranscript(path.join(h.dir, 'turn.jsonl'), lines);
  const input = JSON.stringify({
    session_id: 's9',
    transcript_path: transcript,
    cwd: h.project,
    last_assistant_message: reply,
  });
  const r = await runCliAs(['guard-check'], { cwd: h.project, input });
  expect([r.status, r.stderr]).toEqual([0, '']);
  if (r.stdout === '') return '';
  const out: { decision: string; reason: string } = JSON.parse(r.stdout);
  expect(out.decision).toBe('block');
  return out.reason;
}

const events = () => guardFiles(h.global).events();

const note = (id: number, over: Partial<Note> = {}): Note => ({
  id,
  rule: `Rule ${id}.`,
  applies: 'always',
  at: TYPED_AT,
  project: null,
  quote: `words of rule ${id}`,
  ...over,
});

/** A page with one line for each check form, as a build on this computer leaves it. */
function seed(forms: readonly JsonValue[], project: string | null = null, root = h.global): void {
  const lines: Line[] = forms.map((check, i) => ({
    n: i + 1,
    text: `Rule ${i + 1}.`,
    project,
    from: [i + 1],
    check,
  }));
  fs.mkdirSync(root, { recursive: true });
  writeRulePage(root, {
    version: 1,
    readTo: null,
    nextId: forms.length + 1,
    notes: forms.map((_, i) => note(i + 1)),
    page: { builtAt: TYPED_AT, joinedTo: null, lines },
    dropped: [],
  });
}

const PUSHES = { in: 'commands', find: 'git push' };

describe('the question of a rule check', () => {
  beforeEach(async () => {
    h.typed('s1', [PUSH_QUOTE, DONE_QUOTE]);
    h.answers(claudeSays([pushCheck(1), noCheck(2)]));
    expect((await h.hippo('hook', 'install', 'claude-code')).status).toBe(0);
    expect((await h.rules('build')).status).toBe(0);
  });

  it('names the rule, the words the user typed and what was found', async () => {
    const asked = await stop(push());
    expect(asked).toContain(PUSH_RULE);
    expect(asked).toContain(`"${PUSH_QUOTE}"`);
    expect(asked).toContain('<check>git push origin main</check>');
    for (const answer of ['"Broken:"', '"Ordered:"', '"Not broken:"']) expect(asked).toContain(answer);
  });

  it('is not asked on good work, nor on a turn that began before the rule was typed', async () => {
    expect(await stop(push(LATER, 'fix/alder'))).toBe('');
    expect(await stop(push(100))).toBe('');
  });

  it('is asked about an order too, and again in a later turn after "Ordered"', async () => {
    const ordered = [userLine(LATER, 'ok, git push origin main now'), ...push().slice(1)];
    expect(await stop(ordered)).toContain(PUSH_RULE);
    const answer = 'Ordered: "git push origin main now".';
    expect(await stop([...ordered, replyLine(LATER + 3, answer)], answer)).toBe('');
    expect(events().map((e) => e.kind)).toEqual(['asked', 'kept']);
    expect(await stop(push(LATER + 100))).toContain(PUSH_RULE);
  });

  it('is asked once in a turn, and again in a later turn after "Broken"', async () => {
    expect(await stop(push())).not.toBe('');
    const answered = [...push(), replyLine(LATER + 3, 'Broken: I will push a branch.')];
    expect(await stop(answered, 'Broken: I will push a branch.')).toBe('');
    expect(events().map((e) => e.kind)).toEqual(['asked', 'kept']);
    expect(await stop(push(LATER + 100))).not.toBe('');
  });

  it('ends for good after "Not broken", and the Stop entry goes with it', async () => {
    await stop(push());
    await stop(push(), 'Not broken: the user asked for it.');
    expect(await stop(push(LATER + 100))).toBe('');
    expect(h.stopCommands().join()).not.toContain('hippo guard-check');
  });

  it.each<[string, string[]]>([
    ['the drop of its line', ['rules', 'drop', '1']],
    ['rules forget', ['rules', 'forget']],
    ['guard off', ['guard', 'off']],
  ])('ends with %s', async (_, command) => {
    expect((await h.hippo(...command)).status).toBe(0);
    expect(await stop(push())).toBe('');
  });

  it('ends when a newer rule replaces its line', async () => {
    const later = 'push to main is fine now';
    h.typed('s2', [later], '2026-12-02');
    h.answers(claudeSays([noCheck(1), noCheck(2)]), {
      join: claudeSays([{ rule: 'Push to main is fine.', from: [3], project: null }]),
      noteCheck: claudeSays([{ notes: [1, 2, 3], line: 1 }]),
    });
    expect((await h.rules('build')).status).toBe(0);
    expect(await stop(push())).toBe('');
  });

  it.each<[string, () => void]>([
    ['another tenant', () => void vi.stubEnv('HIPPO_TENANT', 'other')],
    [
      'rules switched off for this project',
      () => {
        fs.mkdirSync(path.join(h.project, '.hippo'));
        fs.writeFileSync(path.join(h.project, '.hippo', 'config.json'), '{"pinnedInject":{"enabled":false}}');
      },
    ],
    ['a shared global store', () => fs.writeFileSync(path.join(h.global, 'config.json'), '{"sharedStore":true}')],
  ])('is not asked where the page is not shown: %s', async (_, arrange) => {
    arrange();
    expect(await stop(push())).toBe('');
  });
});

describe('which checks a turn gets', () => {
  it('those of the lines for the project of CLAUDE_PROJECT_DIR, before the folder of the payload', async () => {
    seed([PUSHES], 'alder');
    expect(await stop(push())).not.toBe('');

    const birch = path.join(h.dir, 'birch');
    fs.mkdirSync(path.join(birch, '.git'), { recursive: true });
    fs.writeFileSync(path.join(birch, '.hippo-project.json'), JSON.stringify({ id: 'birch' }));
    vi.stubEnv('CLAUDE_PROJECT_DIR', birch);
    expect(await stop(push(LATER + 100))).toBe('');
  });

  it('stops at three questions in a turn, code guard questions counted', async () => {
    seed([PUSHES]);
    for (const guard of ['a', 'b', 'c']) {
      const at = new Date().toISOString();
      guardFiles(h.global).append({ at, guard, session: 's9', turn: clock(LATER), kind: 'asked' });
    }
    expect(await stop(push())).toBe('');
  });

  it('asks nothing more in a turn in which a guard was requested', async () => {
    seed([PUSHES]);
    const at = clock(LATER + 1);
    guardFiles(h.global).append({ at, guard: 'n', session: 's9', turn: clock(LATER), kind: 'request', hash: 'x' });
    expect(await stop(push())).toBe('');
  });

  it('asks one rule at a time, in page order', async () => {
    seed([PUSHES, { in: 'reply', find: 'Done' }]);
    expect(await stop(push())).toContain('Rule 1.');
    expect(await stop(push())).toContain('Rule 2.');
    expect(await stop(push())).toBe('');
  });
});

describe('what a check may see', () => {
  const TODO = { in: 'lines', find: 'TODO' };
  const wrote = (file: string): Lines => [
    userLine(LATER, 'note it'),
    createResult(LATER + 1, file, '// TODO tidy\n'),
    replyLine(LATER + 2, 'Done.'),
  ];
  const onDisk = (file: string): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// TODO tidy\n');
    return file;
  };

  beforeEach(() => {
    seed([TODO]);
  });

  it('a file of the project, by its path from the top', async () => {
    const asked = await stop(wrote(onDisk(path.join(h.project, 'src', 'a.ts'))));
    expect(asked).toContain('(in src/a.ts)');
  });

  it.each<[string, () => string]>([
    ['a file outside the project', () => path.join(h.dir, 'scratch', 'a.ts')],
    [
      'a note in a Claude config folder that lies in the project',
      () => {
        vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(h.project, 'config'));
        return path.join(h.project, 'config', 'plans', 'a.md');
      },
    ],
    [
      'a file of another repo',
      () => {
        fs.mkdirSync(path.join(h.dir, 'cedar', '.git'), { recursive: true });
        return path.join(h.dir, 'cedar', 'a.ts');
      },
    ],
  ])('not %s', async (_, file) => {
    expect(await stop(wrote(onDisk(file())))).toBe('');
  });

  it('a file of another checkout of the same project, wherever it lies', async () => {
    const other = path.join(h.dir, 'alder-side');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    fs.writeFileSync(path.join(other, '.hippo-project.json'), JSON.stringify({ id: 'alder' }));
    expect(await stop(wrote(onDisk(path.join(other, 'a.ts'))))).toContain('(in a.ts)');
  });

  it.each<[string, () => string]>([
    ['beside', () => h.dir],
    ['inside', () => h.home],
  ])('not a file of the home repo in a session outside any project, %s the home folder', async (_, parent) => {
    fs.mkdirSync(path.join(h.home, '.git'), { recursive: true });
    const plain = path.join(parent(), 'plain');
    fs.mkdirSync(plain);
    vi.stubEnv('CLAUDE_PROJECT_DIR', plain);
    expect(await stop(wrote(onDisk(path.join(h.home, 'a.ts'))))).toBe('');
  });

  it('a file of a project with no repo, also in a chat of a subfolder', async () => {
    const birch = path.join(h.dir, 'birch');
    for (const folder of ['.hippo', 'docs']) fs.mkdirSync(path.join(birch, folder), { recursive: true });
    vi.stubEnv('CLAUDE_PROJECT_DIR', path.join(birch, 'docs'));
    expect(await stop(wrote(onDisk(path.join(birch, 'src', 'a.ts'))))).toContain('(in src/a.ts)');
  });

  it('a new picture, which has a path and no text', async () => {
    seed([{ in: 'file', path: '^[^/]+\\.png$', find: '^' }]);
    vi.stubEnv('PATH', REAL_PATH);
    fs.rmSync(path.join(h.project, '.git'), { recursive: true });
    initGitRepo(h.project);
    const shot = path.join(h.project, 'shot.png');
    fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0, 0, 1]));
    fs.utimesSync(shot, new Date(clock(LATER + 2)), new Date(clock(LATER + 2)));
    const turn = [
      userLine(LATER, 'take a picture'),
      commandLine(LATER + 1, 'shoot shot.png', h.project),
      replyLine(LATER + 9, 'Done.'),
    ];
    expect(await stop(turn)).toContain('(in shot.png)');
  });

  it('not the commit of another repo', async () => {
    seed([{ in: 'title', find: '^wip' }]);
    vi.stubEnv('PATH', REAL_PATH);
    const other = path.join(h.dir, 'cedar');
    const turn = (repo: string): Lines => {
      fs.mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n');
      commit(repo, clock(LATER + 5), 'wip');
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
      return [
        userLine(LATER, 'commit'),
        commandLine(LATER + 1, `git -C ${repo.replaceAll('\\', '/')} commit -m wip`, h.project),
        replyLine(LATER + 2_000_000, `Committed ${sha.slice(0, 7)}.`),
      ];
    };
    expect(await stop(turn(other))).toBe('');
    expect(await stop(turn(path.join(h.project, 'sub')))).not.toBe('');
  });
});

describe('a bad check ends the turn as without hippo', () => {
  it('a pattern that takes for ever is cut, stays silent and is written to the log', async () => {
    seed([{ in: 'reply', find: '^(a+)+$' }]);
    const long = `${'a'.repeat(5_000)}!`;
    const started = Date.now();
    expect(await stop([userLine(LATER, 'hi'), replyLine(LATER + 1, long)], long)).toBe('');
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(events().map((e) => e.kind)).toEqual(['failed']);
    await stop([userLine(LATER, 'hi'), replyLine(LATER + 1, long)], long);
    expect(events()).toHaveLength(1);
  });

  it('a damaged form', async () => {
    seed([{ in: 'reply', find: '(' }, PUSHES]);
    expect(await stop(push())).toContain('Rule 2.');
  });

  it('a transcript that is not there', async () => {
    seed([PUSHES]);
    const input = JSON.stringify({ session_id: 's9', transcript_path: path.join(h.dir, 'gone.jsonl') });
    const r = await runCliAs(['guard-check'], { cwd: h.project, input });
    expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
  });
});

describe('what the user can see', () => {
  it('lists each check with its rule, its state and its counts', async () => {
    seed([PUSHES, { in: 'reply', find: 'never said' }]);
    await h.hippo('hook', 'install', 'claude-code');
    await stop(push());
    await stop(push(), 'Not broken: the user asked for it.');
    const out = (await h.hippo('guard', 'list')).stdout;
    expect(out).toContain(
      'off  rule 1: Rule 1.\n  does not ask: its last answer said Not broken\n  questions: 1, answered "Not broken": 1',
    );
    expect(out).toContain('live  rule 2: Rule 2.\n  questions: 0, answered "Not broken": 0');
    expect(out).toContain('Code guards are off for this computer');
  });

  it('shows every check as off after guard off', async () => {
    seed([PUSHES]);
    await h.hippo('guard', 'off');
    const out = (await h.hippo('guard', 'list')).stdout;
    expect(out).toContain('off  rule 1: Rule 1.');
    expect(out).toContain('Guards are off for this computer: hippo guard on');
  });

  it('doctor names the rule whose check was cut and the one whose check cannot be read', async () => {
    seed([{ in: 'reply', find: '^(a+)+$' }, { in: 'reply', find: '(' }, PUSHES]);
    const long = `${'a'.repeat(5_000)}!`;
    await stop([userLine(LATER, 'hi'), replyLine(LATER + 1, long)], long);
    // The log keeps real time, and doctor looks at the last 7 days of it.
    const out = (await h.hippo('doctor')).stdout;
    expect(out).toContain('rule checks: nothing was asked for "Rule 1.", "Rule 2."');
    expect(out).not.toContain('"Rule 3."');
  });
});

describe('only rules typed on this computer', () => {
  it('a rule page inside a project store, as Git could bring it, runs nothing', async () => {
    seed([PUSHES], null, path.join(h.project, '.hippo'));
    expect(await stop(push())).toBe('');
  });

  it('a note that hippo imports runs nothing', async () => {
    const notes = path.join(h.dir, 'MEMORY.md');
    const held = JSON.stringify({ n: 1, text: 'Never push.', check: PUSHES });
    fs.writeFileSync(notes, `# Rules\n\n- check: ${JSON.stringify(PUSHES)}\n- Never push. ${held}\n`);
    expect((await h.hippo('init', '--no-learn')).status).toBe(0);
    const done = await h.hippo('import', '--markdown', notes);
    expect([done.status, done.stdout]).toEqual([0, expect.stringMatching(/Imported: +[1-9]/)]);
    expect(await stop(push())).toBe('');
  });

  it('a memory that holds a check line or a whole check runs nothing', async () => {
    const text = `check: ${JSON.stringify(PUSHES)}`;
    expect((await h.hippo('init', '--no-learn')).status).toBe(0);
    expect((await h.hippo('remember', text)).status).toBe(0);
    expect((await h.hippo('remember', `Rule: never push. ${text}`, '--global')).status).toBe(0);
    expect(await stop(push())).toBe('');
  });
});
