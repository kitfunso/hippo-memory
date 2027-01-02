import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { takeFileLock } from '../../src/host/file-lock.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { guardFiles } from '../../src/infra/guards/guard-files.js';
import { ADD_COMMAND, requestText } from '../../src/surface/cli/guard-text.js';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { isJsonString, type JsonValue } from '../../src/base/util/json.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { runInProcess, type InProcessResult } from '../_helpers/run-in-process.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

const QUIET = 'function guard(ctx) { return []; }';
const OURS = { hooks: [{ type: 'command', command: 'hippo guard-check', timeout: 30 }] };
const MINE = { type: 'command', command: 'echo "run hippo guard-check later"' };
const MINE_TOO = { type: 'command', command: 'my-own-stop' };

let fake: FakeHomeHandle;
let note: string;
let root: string;
let settings: string;

/** The whole env of each run, so no variable of this machine can point hippo at a real folder. */
function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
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
    CODEX_HOME: path.join(home, '.codex'),
    COPILOT_HOME: path.join(home, '.copilot'),
    VSCODE_APPDATA: path.join(home, 'vscode'),
    ...extra,
  };
}

const hippo = (args: readonly string[], input?: string, extra?: NodeJS.ProcessEnv): Promise<InProcessResult> =>
  runCliAs(args, { env: env(extra), input, cwd: fake.home });
const add = (code: string | undefined, file = note) => hippo(['guard', 'add', file], code);
const list = async (): Promise<string> => (await hippo(['guard', 'list'])).stdout;
const read = (): string => fs.readFileSync(settings, 'utf8');
const stopGroups = (): JsonValue => JSON.parse(read()).hooks.Stop;
// The per-turn save that `hook install` puts beside the check.
const TURN_SAVE = {
  hooks: [expect.objectContaining({ command: expect.stringContaining('hippo session-end --turn') })],
};
const expectCheckBesideTurnSave = (): void => {
  const groups = stopGroups();
  expect(groups).toHaveLength(2);
  expect(groups).toEqual(expect.arrayContaining([OURS, TURN_SAVE]));
};
const mark = () => fs.existsSync(path.join(root, 'guards', 'on'));
const lockFile = () => path.join(root, 'guards', 'hook.lock');
const saved = () => guardFiles(root).list();

function writeNote(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ntype: feedback\n---\n${body}\n`);
  return file;
}

function seed(value: JsonValue | string): void {
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, isJsonString(value) ? value : JSON.stringify(value));
}

beforeEach(() => {
  fake = withFakeHome('hippo-guard-cli-');
  // hippo prints the guards folder by its real name, and the temp folder of a Mac is a link.
  root = path.join(fs.realpathSync.native(fake.home), 'global');
  settings = path.join(fake.home, '.claude', 'settings.json');
  note = writeNote(path.join(fake.home, '.claude', 'projects', 'p', 'memory', 'rule.md'), 'Never push.');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fake.cleanup();
});

describe('hippo guard add', () => {
  it('saves a guard that list shows with its questions and answers, and opens no store', async () => {
    const done = await add(QUIET);
    expect(done).toMatchObject({ status: 0, stdout: `Saved the guard for ${note}.\n` });
    const [{ id }] = saved();
    const at = new Date(Date.now() + 1000).toISOString();
    for (const turn of ['t1', 't2']) guardFiles(root).append({ at, guard: id, session: 's', turn, kind: 'asked' });
    guardFiles(root).append({ at, guard: id, session: 's', turn: 't1', kind: 'wrong' });

    expect(await list()).toBe(
      `off  ${note}\n  does not run: its last answer said Not broken; add the guard again to restart it\n  questions: 2, answered "Not broken": 1\nGuards are off for this computer: hippo guard on\n` +
        'Requests for new guards need the note hook: hippo hook install claude-code\n',
    );
    expect(fs.existsSync(path.join(root, 'hippo.db'))).toBe(false);
  });

  it.each([
    ['empty input', '  \n', 'no code came in'],
    ['no input', undefined, 'no code came in'],
    ['import()', 'function guard() { import("fs"); return []; }', 'is not allowed'],
    ['code that does not parse', 'function guard( {', '(throws)'],
    ['a result that is no list', 'function guard() { return "secret text"; }', '(not-a-list)'],
    ['a thrown value', 'function guard() { throw new Error("secret text"); }', '(throws)'],
    ['an alarm on an empty turn', 'function guard() { return ["secret text"]; }', 'alarms on an empty turn'],
  ])('refuses %s and keeps the old guard', async (_, code, says) => {
    await add(QUIET);
    const before = saved();
    const done = await add(code);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(says);
    expect(done.stderr).not.toContain('secret text');
    expect(done.stderr.trim().split('\n')).toHaveLength(1);
    expect(saved()).toEqual(before);
  });

  it.each([
    [
      'a file that is not a note',
      () => writeNote(path.join(fake.home, 'other.md'), 'x'),
      'is not a Claude Code memory note',
    ],
    ['a note that does not exist', () => path.join(path.dirname(note), 'absent.md'), 'there is no note at'],
  ])('refuses %s', async (_, file, says) => {
    const done = await add(QUIET, file());
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(says);
    expect(saved()).toEqual([]);
  });

  it('says how to write the word when it refuses import in a regex, and both ways pass', async () => {
    const done = await add('function guard() { return /import (a|b)/.test("") ? ["x"] : []; }');
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('also in a string, a regex or a comment');
    const passes = `function guard() { return /[i]mport (a|b)/.test('imp' + 'ort(') ? [] : []; }`;
    expect(await add(passes)).toMatchObject({ status: 0 });
  });

  it('refuses a guard that throws on a file with no text, and saves one that only alarms there', async () => {
    const throws =
      'function guard(ctx) { return ctx.files.filter((f) => f.after.includes("TODO")).map((f) => f.path); }';
    const done = await add(throws);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('`before` and `after` can be null');
    expect(saved()).toEqual([]);
    expect(await add('function guard(ctx) { return ctx.files.map((f) => f.path); }')).toMatchObject({ status: 0 });
  });

  it('refuses input that did not end, which may be cut', async () => {
    const stdin = new PassThrough();
    stdin.write(QUIET);
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { configurable: true, get: () => stdin });
    for (const [key, value] of Object.entries(env({ HIPPO_STDIN_WAIT_MS: '50' }))) vi.stubEnv(key, value);
    try {
      const done = await runInProcess(() => runCli([process.execPath, HIPPO_BIN, 'guard', 'add', note]));
      expect(done.status).toBe(1);
      expect(done.stderr).toContain('may be cut');
      expect(saved()).toEqual([]);
    } finally {
      Object.defineProperty(process, 'stdin', original);
    }
  });

  it('writes nothing under HIPPO_READ_ONLY=1', async () => {
    const done = await hippo(['guard', 'add', note], QUIET, { HIPPO_READ_ONLY: '1' });
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('read-only');
    expect(fs.existsSync(path.join(root, 'guards'))).toBe(false);
  });

  it('is spelled the same in the usage text', () => {
    expect(COMMANDS.guard.usage?.join('')).toContain(ADD_COMMAND);
  });
});

describe('hippo guard list and remove', () => {
  it('counts a Not broken answer only with its question', async () => {
    await add(QUIET);
    const [{ id: guard }] = saved();
    const question = { guard, session: 's', turn: 'old' };
    guardFiles(root).append({ ...question, kind: 'asked', at: new Date(0).toISOString() });
    guardFiles(root).append({ ...question, kind: 'wrong', at: new Date().toISOString() });
    expect(await list()).toContain('questions: 0, answered "Not broken": 0');
  });

  it('keeps both commands for a 400 character note path and a long old guard', () => {
    const file = '/a'.repeat(197) + '/ab.md';
    const old = { file: '/b'.repeat(197) + '/ab.js', code: 'x'.repeat(10000) };
    const text = requestText(file, '</check>'.repeat(1000), old);
    expect(text.length).toBeLessThanOrEqual(9500);
    expect(text.split(`${ADD_COMMAND} "${file}"`)).toHaveLength(3);
    expect(text).toContain(old.file);
  });

  it('shows the PowerShell pipe beside input redirection', async () => {
    for (const words of [COMMANDS.guard.usage?.join(''), (await add('')).stderr, await list()]) {
      expect(words).toContain('Get-Content -Raw guard.js | hippo guard add "<note file>"');
    }
  });

  it('says how a guard gets made when there is none', async () => {
    expect(await list()).toContain(`No guards yet. To make one, save a function for a note: ${ADD_COMMAND}`);
  });

  it('names the reason for each guard that does not run, and says when guards are on', async () => {
    const make = async (name: string): Promise<{ file: string; id: string }> => {
      const file = writeNote(path.join(path.dirname(note), `${name}.md`), name);
      await add(QUIET, file);
      const entry = saved().find((g) => g.state !== 'damaged' && g.record.note === file)!;
      return { file, id: entry.id };
    };
    const changed = await make('changed');
    const gone = await make('gone');
    const off = await make('off');
    const blocked = await make('blocked');
    const at = new Date(Date.now() + 1000).toISOString();
    writeNote(changed.file, 'new words');
    fs.rmSync(gone.file);
    for (const kind of ['asked', 'wrong'] as const) {
      guardFiles(root).append({ at, guard: off.id, session: 's', turn: '1', kind });
    }
    fs.appendFileSync(path.join(root, 'guards', `${blocked.id}.js`), '\nimport("fs")');
    fs.writeFileSync(path.join(root, 'guards', 'bad.js'), 'no header');
    await hippo(['guard', 'on']);

    const out = await list();
    expect(out).toContain(`changed  ${changed.file}\n  does not run: the note changed`);
    expect(out).toContain(`gone  ${gone.file}\n  does not run: the note is gone`);
    expect(out).toContain(`off  ${off.file}\n  does not run: its last answer said Not broken`);
    expect(out).toContain(`blocked  ${blocked.file}\n  does not run: \`import\` followed by (, . or / is not allowed`);
    expect(out).toContain(`damaged  ${path.join(root, 'guards', 'bad.js')}\n  does not run: hippo cannot read it`);
    expect(out).toContain('Guards are on for this computer.');
  });

  it('removes the guard of a note that is gone, and names list for a path with no guard', async () => {
    await add(QUIET);
    fs.rmSync(note);
    expect(await hippo(['guard', 'remove', note])).toMatchObject({ status: 0 });
    expect(saved()).toEqual([]);
    const again = await hippo(['guard', 'remove', note]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('hippo guard list');
  });

  it.each([
    [['add', 'NOTE', 'other.md'], 'other.md'],
    [['remove', 'NOTE', 'other.md'], 'other.md'],
    [['list', 'x', 'y'], 'x, y'],
    [['on', 'x'], 'x'],
    [['off', 'x'], 'x'],
  ])('refuses the spare words of %j and changes nothing', async (words, spare) => {
    seed({ hooks: { Stop: [{ hooks: [MINE] }] } });
    await add(QUIET);
    if (words[0] === 'off') await hippo(['guard', 'on']);
    const before = [saved(), stopGroups()];
    const done = await hippo(['guard', ...words.map((w) => (w === 'NOTE' ? note : w))]);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(`nothing was changed: ${spare}`);
    expect([saved(), stopGroups()]).toEqual(before);
  });
});

describe('hippo guard on and off', () => {
  it.each([
    ['one group', [{ hooks: [MINE, OURS.hooks[0], MINE_TOO] }]],
    ['two groups', [{ hooks: [MINE] }, OURS, { hooks: [MINE_TOO] }]],
  ])('keep your own Stop entries around ours in %s, through off and uninstall', async (_, stop) => {
    for (const command of [
      ['guard', 'off'],
      ['hook', 'uninstall', 'claude-code'],
    ]) {
      seed({ hooks: { Stop: stop } });
      expect(await hippo(command)).toMatchObject({ status: 0 });
      const left = JSON.stringify(stopGroups());
      expect(left).not.toContain('"hippo guard-check"');
      expect(left).toContain(JSON.stringify(MINE));
      expect(left).toContain(JSON.stringify(MINE_TOO));
    }
  });

  it('leaves settings byte for byte and marks guards on until the first guard', async () => {
    seed('{"hooks": { "Stop": [] }}');
    const before = read();
    expect((await hippo(['guard', 'on'])).stdout).toContain(
      'Guards are on. hippo starts its check with the first guard.',
    );
    expect(read()).toBe(before);
    expect(mark()).toBe(true);
    expect(await list()).toContain('on; no guard runs now');
  });

  it.each(['off', 'gone', 'damaged'])('reports no running guard when the only guard is %s', async (state) => {
    const files = guardFiles(root);
    files.save(note, QUIET);
    const [{ id }] = saved();
    if (state === 'gone') fs.rmSync(note);
    if (state === 'damaged') fs.writeFileSync(files.fileOf(id), 'broken');
    if (state === 'off') {
      const event = { at: new Date().toISOString(), guard: id, session: 's', turn: 't' };
      files.append({ ...event, kind: 'asked' });
      files.append({ ...event, kind: 'wrong' });
    }
    expect(saved()[0].state).toBe(state);
    for (const out of [(await hippo(['guard', 'on'])).stdout, await list()]) {
      expect(out).toContain('Guards are on; no guard runs now.');
    }
  });

  it('adds exactly one check on the first add only when enabled', async () => {
    seed({});
    await add(QUIET);
    expect(read()).toBe('{}');
    await hippo(['guard', 'remove', note]);
    await hippo(['guard', 'on']);
    await add(QUIET);
    expect(stopGroups()).toEqual([OURS]);
    await add(QUIET, writeNote(path.join(path.dirname(note), 'next.md'), 'more'));
    expect(stopGroups()).toEqual([OURS]);
  });

  it('removes only the check on off and last removal and restores it on on', async () => {
    const other = { Stop: [{ hooks: [MINE] }], PostToolUse: [{ hooks: [MINE_TOO] }] };
    seed({ hooks: other });
    await add(QUIET);
    await hippo(['guard', 'on']);
    expect(stopGroups()).toEqual([...other.Stop, OURS]);
    await hippo(['guard', 'off']);
    expect(mark()).toBe(false);
    expect(JSON.parse(read()).hooks).toEqual(other);
    await hippo(['guard', 'on']);
    expect(stopGroups()).toEqual([...other.Stop, OURS]);
    await hippo(['guard', 'remove', note]);
    expect(JSON.parse(read()).hooks).toEqual(other);
    expect(mark()).toBe(true);
  });

  it('keeps the check through init and install and clears the mark on uninstall', async () => {
    seed({});
    await add(QUIET);
    await hippo(['guard', 'on']);
    for (const args of [
      ['init', '--no-learn'],
      ['hook', 'install', 'claude-code'],
    ]) {
      expect((await hippo(args)).status).toBe(0);
      expectCheckBesideTurnSave();
    }
    expect((await hippo(['hook', 'uninstall', 'claude-code'])).status).toBe(0);
    expect(read()).not.toContain('guard-check');
    expect(mark()).toBe(false);
    expect(await list()).toContain('Guards are off');
  });

  it.each<[string, JsonValue, boolean]>([
    ['neither', {}, true],
    ['hook', { hooks: { PostToolUse: [{ hooks: [{ command: 'hippo note-written --log-file log' }] }] } }, false],
    ['plugin', { enabledPlugins: { 'hippo-memory@test': true } }, false],
  ])('reports a missing note hook with %s', async (_, config, missing) => {
    seed(config);
    for (const out of [(await hippo(['guard', 'on'])).stdout, await list()]) {
      expect(out.includes('Requests for new guards need the note hook: hippo hook install claude-code')).toBe(missing);
    }
  });

  it('reads the guards after the lock when another guard replaces the last one', async () => {
    await add(QUIET);
    await hippo(['guard', 'on']);
    const taken = takeFileLock(lockFile());
    if (taken.kind !== 'taken') throw new Error(taken.kind);
    const child = promisify(execFile)(process.execPath, [HIPPO_BIN, 'guard', 'remove', note], {
      env: env(),
      cwd: fake.home,
    });
    try {
      await vi.waitFor(() => expect(saved()).toEqual([]), { timeout: 5000, interval: 20 });
      guardFiles(root).save(writeNote(path.join(path.dirname(note), 'next.md'), 'more'), QUIET);
    } finally {
      taken.lock.release();
      await child;
    }
    expect(stopGroups()).toEqual([OURS]);
  });

  it.each(['held', 'unusable'])('asks for a retry when the lock is %s and repairs a partial removal', async (kind) => {
    await add(QUIET);
    await hippo(['guard', 'on']);
    fs.unlinkSync(lockFile());
    if (kind === 'unusable') fs.mkdirSync(lockFile());
    const taken = kind === 'held' ? takeFileLock(lockFile()) : undefined;
    try {
      const failed = await hippo(['guard', 'remove', note]);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toMatch(/run .*again/i);
      if (kind === 'unusable') expect(failed.stderr).toContain('unable to open database file');
      expect(saved()).toEqual([]);
      expect(stopGroups()).toEqual([OURS]);
    } finally {
      if (taken?.kind === 'taken') taken.lock.release();
      else fs.rmdirSync(lockFile());
    }
    expect((await hippo(['guard', 'remove', note])).stderr).toContain('No guard');
    expect(read()).not.toContain('guard-check');
  });

  it('adds one entry however often it runs, and then leaves the file byte for byte', async () => {
    await add(QUIET);
    seed({ hooks: { Stop: [{ hooks: [MINE] }] } });
    await hippo(['guard', 'on']);
    seed({ hooks: { Stop: [{ hooks: [MINE] }] } });
    expect(await list()).toContain('on, but the check is not in the settings file: hippo guard on');
    expect((await hippo(['guard', 'on'])).stdout).toContain('Guards are on');
    expect((await hippo(['guard', 'on'])).stdout).toContain('Nothing changed');
    expect(stopGroups()).toEqual([{ hooks: [MINE] }, OURS]);

    const compact = JSON.stringify({ hooks: { Stop: [OURS, { hooks: [MINE] }] } });
    seed(compact);
    await hippo(['guard', 'on']);
    expect(read()).toBe(compact);
  });

  it('adds nothing under npx with no installed hippo, and still turns off there', async () => {
    // A copy of the built package in a folder of the npx cache, so hippo finds itself there as under npx.
    const cached = path.join(fake.home, '_npx', 'hippo-memory');
    for (const part of ['package.json', 'bin', path.join('dist', 'bundle')]) {
      fs.cpSync(path.resolve(HIPPO_BIN, '..', '..', part), path.join(cached, part), { recursive: true });
    }
    const fromNpx = (state: string) =>
      spawnSync(process.execPath, [path.join(cached, 'bin', 'hippo.js'), 'guard', state], {
        env: env(),
        cwd: fake.home,
        encoding: 'utf8',
      });
    seed({});
    expect(fromNpx('on').stdout).toContain('Run npm install -g hippo-memory, then run this command again.');
    expect(read()).toBe('{}');
    expect(mark()).toBe(false);
    expect(fs.existsSync(path.join(root, 'guards'))).toBe(false);

    await add(QUIET);
    await hippo(['guard', 'on']);
    expect(stopGroups()).toEqual([OURS]);
    expect(fromNpx('off').stdout).toContain('Guards are off');
    expect(mark()).toBe(false);
    expect(read()).not.toContain('guard-check');
  });

  it('writes nothing on off when guards are off, and keeps a missing file missing', async () => {
    expect((await hippo(['guard', 'off'])).stdout).toContain('Nothing changed');
    expect(fs.existsSync(settings)).toBe(false);
    seed('{"hooks":{}}');
    await hippo(['guard', 'off']);
    expect(read()).toBe('{"hooks":{}}');
    seed({ hooks: { Stop: [OURS] } });
    await hippo(['guard', 'off']);
    expect(read()).not.toContain('guard-check');
  });

  it('keeps the entry through hippo setup, which adds none when guards are off', async () => {
    seed({});
    const setup = () => hippo(['setup', '--no-schedule', '--no-learn']);
    expect(await setup()).toMatchObject({ status: 0 });
    expect(JSON.parse(read()).hooks.SessionEnd).toBeDefined();
    expect(read()).not.toContain('guard-check');

    await hippo(['guard', 'on']);
    await add(QUIET);
    const withSleep = JSON.parse(read());
    withSleep.hooks.Stop.push({ hooks: [{ type: 'command', command: 'hippo sleep' }] });
    seed(withSleep);
    await setup();
    await setup();
    expectCheckBesideTurnSave();
  });

  it.each([
    ['is not JSON', '{oops'],
    ['is read-only', '{}'],
    ['is a list', '[]'],
    ['has hooks that are no object', '{"hooks":[]}'],
    ['has a Stop that is no list', '{"hooks":{"Stop":{}}}'],
  ])('stops with the path when the settings file %s', async (_, text) => {
    await add(QUIET);
    const before = saved();
    seed(text);
    if (text === '{}') fs.chmodSync(settings, 0o444);
    for (const args of [['on'], ['off'], ['add', note], ['remove', note]]) {
      if (args[0] === 'off') fs.writeFileSync(path.join(root, 'guards', 'on'), '');
      const was = mark();
      const done = await hippo(['guard', ...args], QUIET + ' // replacement');
      expect(done.status).toBe(1);
      expect(done.stderr).toContain(settings);
      expect(done.stderr).toContain('so hippo left it unchanged');
      expect(mark()).toBe(was);
      expect(saved()).toEqual(before);
      expect(read()).toBe(text);
    }
  });
});
