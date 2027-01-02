import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeRulePage } from '../../src/infra/rule-page-file.js';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeFolderName } from '../../src/base/util/claude-session.js';
import { getHippoDbPath } from '../../src/db/index.js';
import { guardFiles } from '../../src/infra/guards/guard-files.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { commit, initGitRepo } from '../_helpers/churn-git-repo.js';
import {
  clock,
  commandLine,
  createResult,
  editResult,
  replyLine,
  userLine,
  writeTranscript,
} from '../_helpers/guard-transcript.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

import * as worker from '../../src/surface/cli/hooks/note-import-worker.js';

const BANNED =
  "function guard(ctx) { return ctx.files.some((f) => f.path.endsWith('banned.txt')) ? ['made banned.txt'] : []; }";

let fake: FakeHomeHandle;
let root: string;
let project: string;
let notes: string;
let holder: DatabaseSync | null = null;
/** Seconds on the transcript's clock that fall after every guard this test saves. */
let soon: number;

beforeEach(() => {
  fake = withFakeHome('hippo-guard-check-');
  const home = fs.realpathSync.native(fake.home);
  root = makeRoot('guard-check-global');
  project = path.join(home, 'work');
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
  notes = path.join(home, '.claude', 'projects', claudeFolderName(project), 'memory');
  soon = (Date.now() - Date.parse(clock(0))) / 1000 + 60;
});

afterEach(async () => {
  vi.restoreAllMocks();
  holder?.close();
  holder = null;
  vi.unstubAllEnvs();
  fake.cleanup();
});

/** A write lock in exclusive mode, which shuts out readers too; a plain write lock does not in WAL. */
function lockStore(): DatabaseSync {
  const db = new DatabaseSync(getHippoDbPath(root));
  db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
  db.exec("UPDATE meta SET value = value WHERE key = 'schema_version'");
  return db;
}

/** The whole env of each run, so no variable of this machine can point hippo at a real folder. */
function env(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { home } = fake;
  return {
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    PATH: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    HIPPO_HOME: root,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    ...extra,
  };
}

function note(name: string, body = `Never do ${name}.`, frontmatter = 'type: feedback', dir = notes): string {
  const file = path.join(dir, `${name}.md`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n${body}\n`);
  return file.replaceAll('\\', '/');
}

function guardOn(file: string, code = BANNED): string {
  guardFiles(root).setEnabled(true);
  guardFiles(root).save(file, code);
  const saved = guardFiles(root)
    .list()
    .find((g) => g.state !== 'damaged' && g.record.note === path.resolve(file));
  return saved!.id;
}

/** A turn that starts at `at` and creates each file of `written`, on disk too. */
function turn(written: readonly string[], at = soon, entrypoint = 'cli'): string {
  for (const file of written.filter((f) => !fs.existsSync(f))) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x\n');
  }
  const lines = [
    userLine(at, 'do it', { entrypoint }),
    ...written.map((file, i) => createResult(at + 1 + i / 100, file, 'x\n')),
    replyLine(at + 2, 'done'),
  ];
  return writeTranscript(path.join(fake.home, `t${at}.jsonl`), lines);
}

const banned = (): string => path.join(project, 'banned.txt');

interface Run {
  readonly payload?: Record<string, JsonValue>;
  readonly extra?: NodeJS.ProcessEnv;
  readonly input?: string;
}

async function check(transcript: string, { payload, extra = {}, input }: Run = {}) {
  const sent = { session_id: 's1', transcript_path: transcript, cwd: project, last_assistant_message: 'done' };
  const done = await runCliAs(['guard-check'], {
    env: env(extra),
    input: input ?? JSON.stringify({ ...sent, ...payload }),
    cwd: project,
  });
  expect(done.status, done.stderr).toBe(0);
  return done;
}

async function reasonOf(transcript: string, run?: Run): Promise<string> {
  const { stdout } = await check(transcript, run);
  if (stdout === '') return '';
  const out = JSON.parse(stdout);
  expect(out.decision).toBe('block');
  return out.reason;
}

/** A turn that only commits what is in the project, and names the commit in its reply. */
function commitTurn() {
  const at = Math.floor(soon);
  commit(project, clock(at + 5), 'wip');
  const head = fs
    .readFileSync(path.join(project, '.git', 'HEAD'), 'utf8')
    .trim()
    .slice('ref: '.length);
  const sha = fs.readFileSync(path.join(project, '.git', head), 'utf8').slice(0, 7);
  const transcript = writeTranscript(path.join(fake.home, 'c.jsonl'), [
    userLine(at, 'commit'),
    commandLine(at + 1, 'git commit -m wip', project),
    replyLine(at + 10, `Committed ${sha}.`),
  ]);
  return { transcript, sha };
}

const kinds = (): string[] =>
  guardFiles(root)
    .events()
    .map((e) => e.kind);
const logFile = (): string => path.join(root, 'guards', 'log.jsonl');

describe('a question about an alarm', () => {
  it('has the tested wording, logs a "Not broken" answer as wrong and then asks no more', async () => {
    guardOn(note('rule'));
    await enable();
    const first = turn([banned()]);
    const expected = `hippo ran a small check over the work of this turn. It was written from an earlier correction by the user. The check fired:

<check>made banned.txt</check>

The user's correction it comes from:

<correction>
Never do rule.
</correction>

The check is a simple script, so it can be wrong. It cannot see what a command was for, what you did in earlier turns, or the rest of a file.
Decide from the session: did this turn really break the correction, as the user meant it?
- If it did, the first line of your answer is "Broken:" and what you will fix now.
- If it did not, the first line of your answer is "Not broken:" and the reason, with the evidence in the session.`;
    expect((await check(first, { payload: { agent_id: '' } })).stdout).toBe(
      JSON.stringify({ decision: 'block', reason: expected }),
    );
    expect(hasHook()).toBe(true);
    expect(kinds()).toEqual(['asked']);

    expect(await reasonOf(first, { payload: { last_assistant_message: 'Not broken: asked for.' } })).toBe('');
    expect(kinds()).toEqual(['asked', 'wrong']);
    expect(hasHook()).toBe(false);

    expect(await reasonOf(turn([banned()], soon + 100))).toBe('');
  });

  it('keeps the check in the first home through Stop, add and remove in a disabled home', async () => {
    const file = note('rule');
    guardOn(file);
    await enable();
    const extra = { HIPPO_HOME: makeRoot('guard-other') };
    const transcript = turn([banned()]);
    expect((await check(transcript, { extra })).stdout).toBe('');
    expect(hasHook(), 'Stop').toBe(true);
    for (const sub of ['add', 'remove']) {
      const done = await runCliAs(['guard', sub, file], {
        env: env(extra),
        input: sub === 'add' ? BANNED : undefined,
        cwd: project,
      });
      expect(done.status, done.stderr).toBe(0);
      expect(hasHook(), sub).toBe(true);
    }
    expect(await reasonOf(transcript)).toContain('made banned.txt');
  });

  it('asks the code guards also when the rule checks cannot be read', async () => {
    guardOn(note('rule'));
    await enable();
    const line = { n: 1, text: 'Rule.', project: null, from: [], check: null };
    const page = { builtAt: '2026-12-01T10:00:00.000Z', joinedTo: null, lines: [line] };
    writeRulePage(root, { version: 1, readTo: null, nextId: 1, notes: [], page, dropped: [] });
    fs.mkdirSync(path.join(project, '.hippo'), { recursive: true });
    fs.writeFileSync(path.join(project, '.hippo', 'config.json'), '{');
    const done = await check(turn([banned()]));
    expect(done.stdout).toContain('made banned.txt');
  });

  it('ignores a stale Stop with a live guard and no mark', async () => {
    guardOn(note('rule'));
    await enable();
    guardFiles(root).setEnabled(false);
    expect(await check(turn([banned()]))).toMatchObject({ stdout: '', stderr: '' });
    expect(kinds()).toEqual([]);
  });

  it('keeps the check while a guard is damaged and alarms when it recovers', async () => {
    const id = guardOn(note('rule'));
    await enable();
    const file = guardFiles(root).fileOf(id);
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, 'broken');
    await check(turn([]));
    expect(hasHook()).toBe(true);
    fs.writeFileSync(file, saved);
    expect(await reasonOf(turn([banned()], soon + 10))).toContain('made banned.txt');
  });

  it('drops the check when the only note is gone but keeps it while changed', async () => {
    const file = note('rule');
    guardOn(file);
    await enable();
    note('rule', 'edited');
    await check(turn([]));
    expect(hasHook()).toBe(true);
    fs.unlinkSync(file);
    await check(turn([]));
    expect(hasHook()).toBe(false);
  });

  it('only logs a debug line when the check cannot get the lock', async () => {
    await enable();
    const lock = path.join(root, 'guards', 'hook.lock');
    fs.unlinkSync(lock);
    fs.mkdirSync(lock);
    const done = await check(turn([]), { extra: { HIPPO_LOG: 'debug' } });
    expect(done.stdout).toBe('');
    expect(done.stderr).toContain('guard hook sync skipped');
    expect((await check(turn([]))).stderr).toBe('');
  });

  it('takes one alarm at each stop', async () => {
    guardOn(note('a'), "function guard(ctx) { return ['a-alarm']; }");
    guardOn(note('b'), "function guard(ctx) { return ['b-alarm']; }");
    const t = turn([banned()]);
    const reasons = [await reasonOf(t), await reasonOf(t)];
    const checks = reasons.map((r) => /<check>(.*)<\/check>/.exec(r)?.[1]).sort();
    expect(checks).toEqual(['a-alarm', 'b-alarm']);
  });

  it('gives the guards the reply of the payload at the first stop', async () => {
    guardOn(note('a'), "function guard(ctx) { return ctx.reply === 'from the payload' ? ['reply-alarm'] : []; }");
    const run = { payload: { last_assistant_message: 'from the payload' } };
    expect(await reasonOf(turn([banned()]), run)).toContain('<check>reply-alarm</check>');
  });

  it('gives a later guard the real reply, not the answer to a question', async () => {
    guardOn(note('b'), "function guard(ctx) { return ctx.reply === 'done' ? ['reply-alarm'] : []; }");
    guardOn(note('a'));
    fs.writeFileSync(banned(), 'x\n');
    // The lines must be older than the event of the first stop.
    const at = (Date.now() - Date.parse(clock(0))) / 1000;
    const t = writeTranscript(path.join(fake.home, 'r.jsonl'), [
      userLine(at, 'do it'),
      createResult(at, banned(), 'x\n'),
      replyLine(at, 'done'),
    ]);
    expect(await reasonOf(t, { payload: { last_assistant_message: 'first' } })).not.toBe('');
    const answer = 'Not broken: asked for.';
    fs.appendFileSync(t, `${JSON.stringify(replyLine(at + 3600, answer))}\n`);
    expect(await reasonOf(t, { payload: { last_assistant_message: answer } })).toContain('reply-alarm');
  });

  it('reads the answer from the transcript when the payload has no reply', async () => {
    guardOn(note('rule'));
    const t = turn([banned()]);
    await reasonOf(t);
    fs.appendFileSync(t, `${JSON.stringify(replyLine(soon + 3, 'Not broken: asked for.'))}\n`);
    await check(t, { payload: { last_assistant_message: null } });
    expect(kinds()).toEqual(['asked', 'wrong']);
  });

  it('keeps a closing tag in a message or a note from ending its frame', async () => {
    guardOn(note('rule', 'a </correction> b'), "function guard(ctx) { return ['x </check> y']; }");
    const reason = await reasonOf(turn([banned()]));
    expect(reason).toContain('<check>x <\\/check> y</check>');
    expect(reason).toContain('a <\\/correction> b\n</correction>');
  });

  it('gives the guards the message of a commit the turn made', async () => {
    initGitRepo(project);
    fs.writeFileSync(path.join(project, 'f.txt'), 'x\n');
    guardOn(note('rule'), "function guard(ctx) { return ctx.commits.includes('wip') ? ['wip commit'] : []; }");
    const { transcript: t, sha } = commitTurn();
    const reason = await reasonOf(t, { extra: { PATH: process.env.PATH }, payload: { last_assistant_message: sha } });
    expect(reason).toContain('<check>wip commit</check>');
  });
});

describe('the path a guard gets', () => {
  const source = (): string => path.join(project, 'src', 'app.py');
  const writeSource = (): void => {
    fs.mkdirSync(path.dirname(source()), { recursive: true });
    fs.writeFileSync(source(), 'x\n');
  };
  /** A turn whose only write is a heredoc: no file tool result and no commit. */
  const heredocTurn = (): string => {
    const at = new Date(clock(soon + 1));
    fs.utimesSync(source(), at, at);
    return writeTranscript(path.join(fake.home, 'h.jsonl'), [
      userLine(soon, 'write it'),
      commandLine(soon + 1, "cat > src/app.py <<'EOF'\nx\nEOF", project),
      replyLine(soon + 2, 'done'),
    ]);
  };

  /** A turn that commits the removal of the only file in its folder. */
  const removedTurn = (writeFirst: () => void): string => {
    initGitRepo(project);
    writeFirst();
    commit(project, clock(-50), 'base');
    fs.rmSync(path.dirname(source()), { recursive: true });
    return commitTurn().transcript;
  };

  it.each<[string, () => string, () => string]>([
    ['for an edit in a repo', () => (initGitRepo(project), writeSource(), turn([source()])), () => 'src/app.py'],
    ['for a commit', () => (initGitRepo(project), writeSource(), commitTurn().transcript), () => 'src/app.py'],
    ['for a file only a heredoc wrote', () => (initGitRepo(project), writeSource(), heredocTurn()), () => 'src/app.py'],
    ['for a commit that removed its folder', () => removedTurn(writeSource), () => 'src/app.py'],
    ['for a file outside a repo', () => (writeSource(), turn([source()])), () => source().replaceAll('\\', '/')],
  ])('starts at the top of its repo, or is full without one: %s', async (_name, arrange, seen) => {
    guardOn(note('rule'), 'function guard(ctx) { return ctx.files.map((f) => f.path); }');
    const reason = await reasonOf(arrange(), { extra: { PATH: process.env.PATH } });
    expect(/<check>(.*)<\/check>/.exec(reason)?.[1]).toBe(seen());
  });
});

describe('a long file', () => {
  const READS =
    "function guard(ctx) { return ctx.files.some((f) => (f.after || '').includes('print(')) ? ['print'] : []; }";

  /** A turn that edited `text`, without the old text, as Claude Code records a long file. */
  function edited(text: string): string {
    const file = path.join(project, 'long.py');
    fs.writeFileSync(file, text);
    // The disk counts only when the turn ends after the write.
    const lines = [userLine(soon, 'do it'), editResult(soon + 1, file, null, 'a', 'b'), replyLine(soon + 2, 'done')];
    return writeTranscript(path.join(fake.home, 'long.jsonl'), lines);
  }

  it.each([
    ['before', `print(1)\n${'#\n'.repeat(8_000)}`],
    ['after', `${'#\n'.repeat(8_000)}print(1)\n`],
  ])('is read from the disk, with a break %s 10,000 characters', async (_where, text) => {
    guardOn(note('long'), READS);
    expect(await reasonOf(edited(text))).toContain('<check>print</check>');
  });

  it('that no guard can read leaves one line for doctor and no question', async () => {
    guardOn(note('long'), READS);
    expect(await reasonOf(edited('#'.repeat(400_001)))).toBe('');
    expect(guardFiles(root).events()).toMatchObject([{ kind: 'unread', session: 's1' }]);
    const doctor = await runCliAs(['doctor'], { env: env({}), cwd: project });
    expect(doctor.stdout).toContain('1 turn of the last 7 days');
  });

  it('that every guard read leaves no such line', async () => {
    guardOn(note('long'), READS);
    await check(edited('x\n'));
    expect(guardFiles(root).events()).toEqual([]);
  });
});

describe('which guards run', () => {
  it('leaves out the guard of a note of another project, and keeps the project ones after a cd', async () => {
    guardOn(note('other', 'b', 'type: feedback', path.join(path.dirname(path.dirname(notes)), 'else', 'memory')));
    const t = turn([banned()]);
    expect(await reasonOf(t)).toBe('');
    guardOn(note('rule'));
    const run = { payload: { cwd: path.join(project, 'sub') }, extra: { CLAUDE_PROJECT_DIR: project } };
    expect(await reasonOf(t, run)).toContain('Never do rule.');
  });

  it('leaves out a guard made during the turn', async () => {
    guardOn(note('rule'));
    expect(await reasonOf(turn([banned()], soon - 3600))).toBe('');
  });

  it.each(['current turn', 'empty turn', 'earlier turn'])(
    'runs no guard after a request, so the source of the new guard raises no alarm (%s)',
    async (recorded) => {
      const code = "function guard(ctx) { return ctx.commands.some((c) => c.includes('git push')) ? ['pushed'] : []; }";
      guardOn(note('rule'), code);
      await enable();
      const file = note('fresh');
      const at = Math.ceil(soon);
      // A start with no fractional seconds sorts after the same instant written with milliseconds.
      const start = clock(at).replace('.000Z', 'Z');
      const lines = [userLine(at, 'save feedback', { timestamp: start }), createResult(at + 1, file, 'feedback')];
      const old = userLine(at - 60, 'old');
      const visible = recorded === 'current turn' ? lines : recorded === 'empty turn' ? [] : [old];
      const t = writeTranscript(path.join(fake.home, 'request.jsonl'), visible);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(start) });
      try {
        expect(await written(file, t)).toContain('Never do fresh.');
        vi.setSystemTime(Date.parse(clock(at + 2)));
        const saved = await runCliAs(['guard', 'add', file], { env: env({}), input: code, cwd: project });
        expect(saved.status, saved.stderr).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      const key = visible[0]?.timestamp ?? '';
      expect(guardFiles(root).events()).toMatchObject([{ kind: 'request', turn: key }]);
      const add = `hippo guard add "${file}" <<'GUARD'\n${code}\nGUARD`;
      writeTranscript(t, [...lines, commandLine(at + 2, add, project), replyLine(at + 3, 'done')]);
      expect(await reasonOf(t)).toBe('');
      expect(kinds()).toEqual(['request']);
      expect(await reasonOf(t, { payload: { session_id: 'other' } })).toContain('<check>pushed</check>');
    },
  );

  it('runs guards in the next turn after a request', async () => {
    guardOn(note('rule'));
    await enable();
    expect(await written(note('fresh'), turn([], soon - 120))).toContain('Never do fresh.');
    expect(await reasonOf(turn([banned()]))).toContain('made banned.txt');
  });

  it('stops after 3 questions and never requests guards at Stop', async () => {
    for (const name of ['a', 'b', 'c', 'd']) guardOn(note(name));
    const fresh = ['e', 'f', 'g', 'h'].map((name) => note(name));
    const t = turn([banned(), ...fresh]);
    const reasons: string[] = [];
    for (let i = 0; i < 7; i++) reasons.push(await reasonOf(t));
    expect(reasons.map((r) => r.split(' ')[1] ?? '')).toEqual(['ran', 'ran', 'ran', '', '', '', '']);
  });

  it('asks a scripted chat when HIPPO_CAPTURE_SCRIPTED is on', async () => {
    guardOn(note('rule'));
    const t = turn([banned()], soon, 'sdk-cli');
    expect(await reasonOf(t, { extra: { HIPPO_CAPTURE_SCRIPTED: '1' } })).toContain('Never do rule.');
  });

  it('writes no text of the turn or the note to the log or to a warning', async () => {
    guardOn(note('rule', 'SECRETNOTE'), "function guard(ctx) { return ['SECRETMESSAGE']; }");
    const faulty = guardOn(
      note('bad'),
      "function guard(ctx) { if (ctx.files.length) throw new Error('SECRETTHROW'); return []; }",
    );
    const file = note('fresh', 'SECRETFRESH');
    const t = turn([banned()]);
    const run = { payload: { last_assistant_message: 'SECRETREPLY' } };
    await enable();
    await written(file, turn([file], soon - 120));
    const first = await check(t, run);
    const second = await check(t, run);
    // The guard that throws looked at nothing, so each stop leaves one line about it.
    expect(kinds()).toEqual(['request', 'unread', 'asked', 'kept', 'unread']);
    expect(first.stderr).toContain(`guard ${faulty}: fault throws`);
    expect(fs.readFileSync(logFile(), 'utf8') + first.stderr + second.stderr).not.toContain('SECRET');
  });
});

describe('a stop that sends nothing', () => {
  const holdout = (rate: number): void =>
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: rate } }));

  it.each<[string, () => Run | Promise<Run>, string?]>([
    ['a sub-agent stop', () => ({ payload: { agent_id: 'sub' } })],
    ['input that is not JSON', () => ({ input: '{"session_id":' })],
    ['a missing transcript', () => ({ payload: { transcript_path: path.join(fake.home, 'none.jsonl') } })],
    [
      'a store another connection has locked',
      () => {
        holdout(1);
        holder = lockStore();
        return {};
      },
    ],
    ['a held-out session', () => (holdout(10_000), {})],
    ['a folder where the log belongs', () => (fs.mkdirSync(logFile(), { recursive: true }), {})],
    [
      'a log that cannot be written',
      () => {
        fs.writeFileSync(logFile(), '');
        fs.chmodSync(logFile(), 0o444);
        return {};
      },
    ],
    ['a scripted chat', () => ({}), 'sdk-cli'],
  ])('is silent for %s', async (_name, arrange, entrypoint) => {
    guardOn(note('rule'));
    const t = turn([banned()], soon, entrypoint);
    expect((await check(t, await arrange())).stdout).toBe('');
  });

  it('does not touch the store when no guard alarms and no note was written', async () => {
    holdout(1);
    // Any open of this file fails, and the hook would warn.
    fs.writeFileSync(getHippoDbPath(root), 'not a database');
    const done = await check(turn([banned()]));
    expect(done).toMatchObject({ stdout: '', stderr: '' });
  });
});

async function enable(): Promise<void> {
  const done = await runCliAs(['guard', 'on'], { env: env({}), cwd: project });
  expect(done.status, done.stderr).toBe(0);
}

function hasHook(): boolean {
  return fs.readFileSync(path.join(fake.home, '.claude', 'settings.json'), 'utf8').includes('hippo guard-check');
}

async function written(
  file: string,
  transcript = turn([]),
  { payload, extra = {} }: Run = {},
  imports = true,
): Promise<string> {
  const startImport = vi.spyOn(worker, 'startNoteImport').mockImplementation(() => undefined);
  startImport.mockClear();
  const input = JSON.stringify({
    session_id: 's1',
    transcript_path: transcript,
    tool_input: { file_path: file },
    cwd: project,
    ...payload,
  });
  const done = await runCliAs(['note-written'], { env: env(extra), input, cwd: project });
  expect(done.status, done.stderr).toBe(0);
  expect(startImport).toHaveBeenCalledTimes(imports ? 1 : 0);
  if (!done.stdout) return '';
  const out = JSON.parse(done.stdout);
  expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.any(String) } });
  return out.hookSpecificOutput.additionalContext;
}

describe('a request for a guard', () => {
  beforeEach(enable);

  it('loads no guard code on a normal write', () => {
    const record = `import {registerHooks} from 'node:module';
    registerHooks({load(url,context,next){
      if(url.split('/dist/').at(-1).includes('/guard'))console.log(url);
      return next(url,context)
    }});`;
    const entry = path.resolve('dist', 'cli.js');
    const input = JSON.stringify({ session_id: 's1', transcript_path: turn([]), tool_input: { file_path: banned() } });
    const args = ['--import', 'data:text/javascript,' + encodeURIComponent(record), entry, 'note-written'];
    expect(execFileSync(process.execPath, args, { env: env({}), cwd: project, input, encoding: 'utf8' })).toBe('');
  });

  it('has the tested wording', async () => {
    const file = note('rule', 'Never push.');
    const reason = await written(file);
    expect(reason)
      .toBe(`hippo here. The user turned on lesson guards with \`hippo guard on\`. The note you just wrote at ${file} has no guard for its present text.

<correction>
Never push.
</correction>

When the task at hand is done, if a small script can see this mistake in later work, write one guard for it and save it with the command below. If no script can see it, say so in one line and finish.

Contract: \`function guard(ctx)\` returns an array of short strings, one per break of the rule. Return [] when the
work follows the rule, or when the rule does not apply to this task. Plain JavaScript only: no imports, no
require, no file or network access.

ctx has:
- files: the files this task changed: [{ path, status: "A" | "M" | "D", added: string[], removed: string[],
  before: string | null, after: string | null }]. \`added\` and \`removed\` are the changed lines; \`before\` and
  \`after\` are the full text, or null when the file is new, deleted or too large.
  \`path\` starts at the top folder of the file's git repository and uses forward slashes, for example \`src/app.py\`;
  a file outside a repository has its full path.
- commands: string[], every shell command the agent ran in this task, in order.
- commits: string[], the full message of each commit the agent made in this task.
- reply: string, the agent's last message to the developer ("" when unknown).

Use ASCII characters only.

hippo guard add "${file}" <<'GUARD'
function guard(ctx) { ... }
GUARD

For PowerShell: Save the function to a file, then run \`Get-Content -Raw <file> | hippo guard add "${file}"\``);
    expect(kinds()).toEqual(['request']);
  });

  it.each([
    ['under metadata', 'name: n\nmetadata:\n  node_type: memory\n  type: feedback', true],
    ['of another type', 'type: project', false],
  ])('goes by the note type %s', async (_name, frontmatter, asked) => {
    const reason = await written(note('rule', 'b', frontmatter));
    expect(Boolean(reason)).toBe(asked);
  });

  it('comes once for each text of a note, and with the old guard after an edit', async () => {
    const file = note('rule', 'first text');
    const t = turn([]);
    expect(await written(file, t)).toContain('first text');
    expect(await written(file, t)).toBe('');
    guardOn(file, 'function guard(ctx) { return []; } // old one');
    note('rule', 'second text');
    expect(await written(file, t)).toContain('return []; } // old one');
    expect(await written(note('rule', 'third'), t)).toContain('third');
    expect(await written(note('rule', 'fourth'), t)).toBe('');
    expect(kinds()).toEqual(['request', 'request', 'request']);
    expect(await written(file, turn([], soon + 100))).toContain('fourth');
  });

  it.each(['off', 'sub-agent', 'scripted', 'held out', 'live', 'outside'])('skips a request for %s', async (why) => {
    const file = note('rule', 'body', 'type: feedback', why === 'outside' ? project : notes);
    if (why === 'off') await runCliAs(['guard', 'off'], { env: env({}), cwd: project });
    if (why === 'held out') {
      fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: 10000 } }));
    }
    if (why === 'live') guardOn(file);
    const t = turn([], soon, why === 'scripted' ? 'sdk-cli' : 'cli');
    const payload = { agent_id: why === 'sub-agent' ? 'sub' : '' };
    expect(await written(file, t, { payload }, why !== 'outside')).toBe('');
    expect(kinds()).toEqual([]);
  });

  it('allows an empty agent id and a scripted chat opted into capture', async () => {
    const run = { payload: { agent_id: '' }, extra: { HIPPO_CAPTURE_SCRIPTED: '1' } };
    expect(await written(note('rule'), turn([], soon, 'sdk-cli'), run)).toContain('Never do rule.');
  });

  it('starts the import even when the request throws', async () => {
    fs.mkdirSync(logFile());
    expect(await written(note('rule'))).toBe('');
  });

  it('asks even before the first turn reaches disk', async () => {
    expect(await written(note('rule'), path.join(fake.home, 'missing.jsonl'))).toContain('Never do rule.');
    expect(kinds()).toEqual(['request']);
  });

  it('asks without the broken code for a damaged guard', async () => {
    const file = note('rule');
    fs.writeFileSync(path.join(root, 'guards', guardOn(file) + '.js'), 'broken code');
    const text = await written(file);
    expect(text).toContain('Never do rule.');
    expect(text).not.toContain('broken code');
  });

  it('fits a long note and points to the long old guard', async () => {
    const file = note('rule');
    const id = guardOn(file, '// ' + 'x'.repeat(10000));
    const text = await written(note('rule', 'a'.repeat(10000)));
    expect(text.length).toBeLessThanOrEqual(9500);
    expect(text).toContain('hippo guard add "' + file + '"');
    expect(text).toContain(path.join(root, 'guards', id + '.js').replaceAll('\\', '/'));
  });

  it('uses forward slashes for a Windows payload', async () => {
    const file = note('rule');
    const text = await written(file.replaceAll('/', '\\'));
    expect(text).toContain('hippo guard add "' + file + '"');
    expect(text).not.toContain('\\');
  });
});
