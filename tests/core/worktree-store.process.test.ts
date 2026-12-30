// A git worktree outside its repo reads and writes the main checkout's store, through the built CLI.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readSessionScan, recordSessionDigest } from '../../src/surface/capture/session-digest.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeStore } from '../_helpers/make-root.js';
import { hippoOut } from '../_helpers/spawn-hippo.js';

let away: string;
let main: string;
let store: string;
let wt: string;
let env: NodeJS.ProcessEnv;

const HOOK = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
const hippo = (cwd: string, ...args: string[]): string => hippoOut(args, { cwd, env, input: '{}' });
const git = (...args: string[]): void => {
  execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, stdio: 'pipe' });
};

beforeAll(() => {
  ({ base: main, root: store } = makeStore('wt-main'));
  away = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-wt-away-'));
  const home = path.join(away, 'home');
  fs.mkdirSync(home);
  env = { ...process.env, HOME: home, USERPROFILE: home, HIPPO_HOME: path.join(home, 'global') };
  env.HIPPO_SKIP_SCHEDULE = '1';
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'first');
  wt = path.join(away, 'elsewhere');
  git('worktree', 'add', '-q', '-b', 'side', wt);
});

afterAll(() => fs.rmSync(away, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('a git worktree outside its repo', () => {
  it('recalls a note made in the main checkout, and the prompt hook prints it', () => {
    hippo(main, 'remember', 'the zebra deploy needs a warm cache first', '--pin');
    expect(hippo(wt, 'recall', 'zebra deploy')).toContain('warm cache');
    expect(hippo(wt, ...HOOK)).toContain('warm cache');
  });

  it("writes notes the main checkout recalls, under the main repo's project name", () => {
    hippo(wt, 'remember', 'the walrus migration must run before the indexer');
    expect(hippo(main, 'recall', 'walrus migration')).toContain('walrus migration');
    // The row's markdown mirror is where its stamped project shows.
    const notes = path.join(store, 'episodic');
    const mirror = fs
      .readdirSync(notes)
      .map((f) => fs.readFileSync(path.join(notes, f), 'utf8'))
      .find((t) => t.includes('walrus'));
    expect(mirror?.split(/\r?\n/)).toContain(`origin_project: ${path.basename(main).toLowerCase()}`);
    expect(fs.existsSync(path.join(wt, '.hippo'))).toBe(false);
  });

  it('names the main checkout when init or a missing store stops a command', () => {
    expect(() => hippo(wt, 'init', '--no-hooks', '--no-schedule', '--no-learn')).toThrow(/or the main checkout/);
    expect(hippo(wt, 'init', '--use-parent', '--no-hooks', '--no-schedule', '--no-learn')).toContain(
      `Already initialized at ${fs.realpathSync.native(store)}`,
    );
    expect(() => hippo(away, 'sleep')).toThrow(/a git worktree's main checkout/);
  });

  it('digests a session that ran there, with its files named from the worktree', async () => {
    vi.stubEnv('HIPPO_HOME', env.HIPPO_HOME ?? '');
    const transcript = path.join(away, 'session.jsonl');
    const line = (type: string, content: string | object[]): string =>
      JSON.stringify({ type, cwd: wt, message: { role: type, content } });
    const edit = { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: path.join(wt, 'indexer.ts') } };
    fs.writeFileSync(
      transcript,
      [
        line('user', 'fix the indexer start order'),
        line('assistant', [edit]),
        line('user', [{ type: 'tool_result', tool_use_id: 'e1', content: 'done' }]),
        line('assistant', [{ type: 'text', text: 'The indexer now starts after the migration finishes.' }]),
      ].join('\n'),
    );
    const said: string[] = [];
    await recordSessionDigest(
      store,
      sqliteStore(store),
      readSessionScan(transcript, (m) => said.push(m)),
      {
        key: 'wt-session',
        tenantId: 'default',
        config: { defaultHalfLifeDays: 7 },
        log: (m) => said.push(m),
      },
    );
    expect(said.join('\n')).toMatch(/digest: wrote \d+ sentence\(s\), 1 file\(s\)/);
  });
});
