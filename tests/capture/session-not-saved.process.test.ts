// The next start of Claude Code tells the user that the save at the end of a session failed, with the store and the reason.
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { hippoOut, hippoRun } from '../_helpers/spawn-hippo.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { waitFor } from '../_helpers/wait-for.js';
import { childEnv } from '../_helpers/with-fake-home.js';

const PLUGIN = path.resolve(__dirname, '..', '..', 'extensions', 'claude-code-plugin');
const IS_FOLDER = 'EISDIR: illegal operation on a directory, read';
const NOT_A_DB = 'file is not a database';

let home: string;
let own: string;
let bare: string;
let shared: string;
let log: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  const base = fs.realpathSync.native(makeRoot('not-saved', { init: false }));
  home = path.join(base, 'home');
  own = path.join(base, 'own');
  bare = path.join(base, 'bare');
  for (const folder of [home, own, bare]) fs.mkdirSync(folder);
  shared = path.join(home, '.hippo');
  initTestStore(shared);
  initTestStore(path.join(own, '.hippo'));
  log = path.join(base, 'sleep.log');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  // Both files, so cmd.exe and sh each find a hippo on PATH.
  fs.writeFileSync(path.join(bin, 'hippo.cmd'), `@"${process.execPath}" "${HIPPO_BIN}" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'hippo'), `#!/bin/sh\nexec "${process.execPath}" "${HIPPO_BIN}" "$@"\n`, {
    mode: 0o755,
  });
  const { PATH, Path, ...rest } = process.env;
  env = { ...rest, PATH: `${bin}${path.delimiter}${PATH ?? Path}`, HOME: home, USERPROFILE: home, HIPPO_HOME: shared };
});

/** A chat with `words` said, or a folder in its place, which no save can read. */
function chat(name: string, words: string | null): string {
  const file = path.join(home, `${name}.jsonl`);
  if (words === null) fs.mkdirSync(file);
  else {
    const line = (role: string, content: string) => JSON.stringify({ type: role, message: { role, content } });
    fs.writeFileSync(file, words === '' ? '' : `${line('user', words)}\n${line('assistant', 'I wrote that down.')}\n`);
  }
  return file;
}

/** One end of a session: the worker that every end hook starts, waited for. */
function end(cwd: string, transcript: string | null, extra: readonly string[] = []): void {
  const file = transcript === null ? [] : ['--transcript', transcript];
  const args = ['__session-end-worker', ...file, '--session-id', 's1', '--log-file', log, ...extra];
  expect(hippoRun(args, { cwd, env }).status).toBe(0);
}

/** What the user reads at the next start; stdout must be one JSON object or nothing. */
function told(out: string): string {
  return out === '' ? '' : JSON.parse(out).systemMessage;
}
const start = (): string => told(hippoOut(['last-sleep', '--path', log], { cwd: own, env }));

const breakStore = (root: string): void => {
  for (const name of fs.readdirSync(root)) if (name.startsWith('hippo.db')) fs.rmSync(path.join(root, name));
  fs.writeFileSync(path.join(root, 'hippo.db'), 'not a database '.repeat(400));
};
const lost = (store: string, reason: string): string => `the last session was not saved (${store}: ${reason})`;
const line = (...parts: string[]): string => `Hippo: ${parts.join('; ')}. Run hippo doctor for details.`;

interface HookCommand {
  readonly command: string;
  readonly args?: readonly string[];
}

/** Runs one command of a Claude Code hook file as Claude Code does: a hook with `args` starts without a shell. */
function runHook(hookFile: string, event: string, verb: string, payload: Record<string, string>): string {
  const groups: { hooks: HookCommand[] }[] = JSON.parse(fs.readFileSync(hookFile, 'utf8')).hooks[event];
  const hook = groups.flatMap((g) => g.hooks).find((h) => [h.command, ...(h.args ?? [])].join(' ').includes(verb))!;
  const args = hook.args?.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN)) ?? [];
  const opts = { shell: !hook.args, cwd: own, env: childEnv(env), input: JSON.stringify(payload) };
  return spawnSync(hook.command, args, { ...opts, encoding: 'utf8' }).stdout;
}

describe('the next start tells that the last session was not saved', () => {
  it.each([
    ['settings hooks', () => path.join(home, '.claude', 'settings.json'), 'claude-code-sleep.log'],
    ['plugin', () => path.join(PLUGIN, 'hooks', 'hooks.json'), 'last-sleep.log'],
  ])('once, in the one line of the %s of Claude Code', async (_name, hookFile, logName) => {
    hippoOut(['hook', 'install', 'claude-code'], { cwd: own, env });
    const hookLog = path.join(shared, 'logs', logName);
    const payload = { session_id: 's1', cwd: own, transcript_path: chat('folder', null) };
    runHook(hookFile(), 'SessionEnd', 'session-end', payload);
    const ended = () => fs.existsSync(hookLog) && fs.readFileSync(hookLog, 'utf8').includes('active snapshot(s)');
    await waitFor(ended, { timeoutMs: 20_000, what: 'the end worker' });
    const next = () => runHook(hookFile(), 'SessionStart', 'last-sleep', payload);
    expect(told(next())).toBe(line(lost(path.join(own, '.hippo'), IS_FOLDER)));
    expect(next()).toBe('');
  });

  it('and not the failed sleep of the same store in the same end, also for the shared store', () => {
    breakStore(path.join(own, '.hippo'));
    end(own, chat('a', 'We decided to keep the Alder queue on port 7431.'));
    expect(start()).toBe(line(lost(path.join(own, '.hippo'), NOT_A_DB)));
    breakStore(shared);
    end(bare, chat('b', 'We decided to keep the Birch cache at 40 entries.'));
    expect(start()).toBe(line(lost(shared, NOT_A_DB)));
  });

  it('after a later good session too, each text once in the log and one part for each store', () => {
    const folder = chat('folder', null);
    end(own, folder);
    end(own, folder);
    end(bare, folder);
    end(own, chat('good', 'We decided to keep the Cedar index in one file.'));
    const lines = fs.readFileSync(log, 'utf8').split('\n');
    expect(lines.filter((text) => text.startsWith('[hippo] session not saved: '))).toHaveLength(2);
    expect(start()).toBe(line(lost(shared, IS_FOLDER), lost(path.join(own, '.hippo'), IS_FOLDER)));
  });

  // Root and Windows read the file all the same.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'with one text for every chat file that may not be read, so the log cannot grow',
    () => {
      for (const name of ['a', 'b']) {
        const file = chat(name, 'We decided to keep the Alder queue on port 7431.');
        fs.chmodSync(file, 0o000);
        end(own, file);
      }
      expect(start()).toBe(line(lost(path.join(own, '.hippo'), "EACCES: permission denied, open 'the chat file'")));
    },
  );

  it('but not for a chat that lost nothing', () => {
    end(own, chat('good', 'We decided to keep the Cedar index in one file.'));
    end(own, path.join(home, 'never-made.jsonl'));
    end(own, null);
    end(own, chat('empty', ''));
    expect(start()).toBe('');
  });

  it.each(['turn', 'notes'])('but not for a failed %s save after a reply, which the next save reads again', (close) => {
    breakStore(path.join(own, '.hippo'));
    end(own, chat('a', 'We decided to keep the Alder queue on port 7431.'), ['--close', close]);
    expect(fs.readFileSync(log, 'utf8')).toContain(`session-end: capture failed: ${NOT_A_DB}`);
    expect(start()).toBe('');
  });

  it('and leaves the words of a failed sleep alone as they were', () => {
    const store = path.join(own, '.hippo');
    breakStore(store);
    end(own, null);
    expect(start()).toBe(`Hippo: the last sleep failed (${store}: ${NOT_A_DB}). Run hippo doctor for details.`);
  });

  it('and still tells a sleep that failed in a later end', () => {
    const store = path.join(own, '.hippo');
    end(own, chat('folder', null));
    breakStore(store);
    end(own, null);
    expect(start()).toBe(line(lost(store, IS_FOLDER), `the last sleep failed (${store}: ${NOT_A_DB})`));
  });
});
