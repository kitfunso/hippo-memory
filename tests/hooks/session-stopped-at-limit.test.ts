// `hippo stop-failure` marks a session whose turn ended at a limit, and `hippo session stopped` lists
// it until it goes on or ends; the mark reaches no agent.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPerson, undoForget } from '../../src/api/memories/forget-person.js';
import type { StoppedSession } from '../../src/base/ports/store/sessions.js';
import { readUndoFile } from '../../src/host/undo-file.js';
import {
  installJsonHooks,
  resolveJsonHookPaths,
  uninstallJsonHooks,
} from '../../src/surface/hooks-install/json-hooks.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { noClaudeOnPath } from '../_helpers/fake-claude.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { initTestStore } from '../_helpers/store-template.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

const PROMPT_HOOK = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];

let project = '';
let bare = '';
let home: FakeHomeHandle | null = null;

beforeEach(() => {
  project = makeStore('stopped').base;
  bare = makeRoot('stopped-bare', { init: false });
  for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
  const global = join(makeRoot('stopped-global', { init: false }), 'global');
  initTestStore(global);
  vi.stubEnv('HIPPO_HOME', global);
});

afterEach(() => {
  vi.useRealTimers();
  home?.cleanup();
  home = null;
});

type Fields = Record<string, string>;

const payload = (session: string, cwd: string, over: Fields = {}): string =>
  JSON.stringify({
    session_id: session,
    cwd,
    hook_event_name: 'StopFailure',
    error: 'rate_limit',
    error_details: '429 Too Many Requests',
    last_assistant_message: "You've hit your made-up limit, zebraword",
    ...over,
  });
const fire = (cwd: string, input: string) => runCliAs(['stop-failure'], { cwd, input });

async function listed(cwd: string): Promise<StoppedSession[]> {
  const { stdout } = await runCliAs(['session', 'stopped', '--json'], { cwd });
  return JSON.parse(stdout).sessions;
}
const ids = async (cwd: string): Promise<string[]> => (await listed(cwd)).map((s) => s.sessionId);

describe('hippo stop-failure', () => {
  it('lists a session once after two stops, with its newest time and folder', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2026-03-01T12:00:00.000Z');
    await fire(project, payload('win-alder', '/work/one'));
    vi.setSystemTime('2026-03-01T13:00:00.000Z');
    const huge = { last_assistant_message: 'x'.repeat(5_000_000) };

    const second = await fire(project, payload('win-alder', '/work/two', huge));

    expect([second.status, second.stdout]).toEqual([0, '']);
    expect(await listed(project)).toEqual([
      { sessionId: 'win-alder', stoppedAt: '2026-03-01T13:00:00.000Z', folder: '/work/two' },
    ]);
    const text = await runCliAs(['session', 'stopped'], { cwd: project });
    expect(text.stdout).toBe('win-alder\t2026-03-01T13:00:00.000Z\t/work/two\n');
    vi.setSystemTime('2026-04-05T12:00:00.000Z');
    expect(await listed(project)).toEqual([]);
  });

  it.each([
    ['a server error', payload('win-alder', '/work', { error: 'server_error' })],
    ['a billing error', payload('win-alder', '/work', { error: 'billing_error' })],
    ['a sub-agent', payload('win-alder', '/work', { agent_id: 'agent-1' })],
    ['a cut payload', payload('win-alder', '/work').slice(0, 40)],
    ['an empty payload', ''],
    [
      'a huge message of another error',
      payload('win-alder', '/work', { error: 'server_error', last_assistant_message: 'x'.repeat(5_000_000) }),
    ],
    ['an id that no command can carry', payload('../win alder', '/work')],
  ])('makes no mark for %s', async (_what, input) => {
    const run = await fire(project, input);

    expect([run.status, run.stdout]).toEqual([0, '']);
    expect(await listed(project)).toEqual([]);
  });

  it('makes no mark and no store where there is none', async () => {
    const none = join(bare, 'no-global');
    vi.stubEnv('HIPPO_HOME', none);

    const run = await fire(bare, payload('win-alder', bare));

    expect([run.status, run.stdout]).toEqual([0, '']);
    expect([none, join(bare, '.hippo')].map((root) => existsSync(join(root, 'hippo.db')))).toEqual([false, false]);
  });

  it.each([
    ['a folder with its own store', () => project],
    ['a folder with no store', () => bare],
  ])('takes a session off the list on its next prompt and on its end, in %s', async (_where, folder) => {
    const cwd = folder();
    await fire(cwd, payload('win-alder', cwd));
    await fire(cwd, payload('win-birch', cwd));
    const prompt = (session: string, over: Fields = {}) => {
      const sent = { session_id: session, cwd, hook_event_name: 'UserPromptSubmit', prompt: 'go on', ...over };
      return runCliAs(PROMPT_HOOK, { cwd, input: JSON.stringify(sent) });
    };
    const end = (close: string) =>
      runCliAs(['__session-end-worker', '--session-id', 'win-birch', '--close', close], { cwd });

    await prompt('win-birch', { agent_id: 'agent-1' });
    expect((await ids(cwd)).sort()).toEqual(['win-alder', 'win-birch']);
    await prompt('win-alder');
    expect(await ids(cwd)).toEqual(['win-birch']);
    // A reply's end can run late, so it must not remove the mark of a newer stop.
    await end('turn');
    expect(await ids(cwd)).toEqual(['win-birch']);
    await end('full');
    expect(await ids(cwd)).toEqual([]);
  });

  it('keeps marks out of context, session events and wm, and the limit words out of the store', async () => {
    await fire(project, payload('win-alder', project));
    const run = (...args: string[]) => runCliAs(args, { cwd: project });

    for (const args of [
      ['context', '--auto', '--budget', '1500'],
      ['wm', 'read'],
      ['wm', 'read', '--scope', 'session-stopped'],
      ['session', 'show', '--json'],
    ]) {
      expect((await run(...args)).stdout, args.join(' ')).not.toContain('win-alder');
    }
    expect((await run('wm', 'clear')).stdout).toBe('Cleared 0 working memory entries.\n');
    expect((await run('wm', 'push', '--scope', 'session-stopped', '--content', 'Made-up note')).status).toBe(1);
    expect(await ids(project)).toEqual(['win-alder']);

    const store = join(project, '.hippo');
    const files = readdirSync(store).filter((file) => file.startsWith('hippo.db'));
    expect(files.filter((file) => readFileSync(join(store, file)).includes('zebraword'))).toEqual([]);
  });

  it('loses the name of a forgotten person from a mark, and gets it back with the undo', async () => {
    const folder = '/work/Anouk Verhaeghe/site';
    await fire(project, payload('win-alder', folder));
    const ctx = apiCtx(join(project, '.hippo'));
    const undoPath = join(project, '.hippo', 'undo', 'run', '1.json');
    const asked = { names: ['Anouk Verhaeghe'], ids: [] };

    await forgetPerson(ctx, asked, { undoPath, importSpool: () => Promise.resolve(0) });

    const marks = async () => (await listed(project)).map((s) => [s.sessionId, s.folder]);
    expect(await marks()).toEqual([['win-alder', '/work/[removed]/site']]);
    await undoForget(ctx, readUndoFile(undoPath));
    expect(await marks()).toEqual([['win-alder', folder]]);
  });
});

describe('the StopFailure hook install', () => {
  it('adds the hook to an earlier install once, and uninstall removes it', () => {
    home = withFakeHome('hippo-stopped-install-');
    noClaudeOnPath();
    const { settings } = resolveJsonHookPaths('claude-code');
    mkdirSync(dirname(settings), { recursive: true });
    const earlier = { SessionEnd: [{ hooks: [{ type: 'command', command: 'hippo session-end', timeout: 30 }] }] };
    writeFileSync(settings, JSON.stringify({ hooks: earlier }));
    const hooks = () => JSON.parse(readFileSync(settings, 'utf8')).hooks;

    expect(installJsonHooks('claude-code').installedStopFailure).toBe(true);
    expect(installJsonHooks('claude-code').installedStopFailure).toBe(false);

    expect(hooks().StopFailure).toEqual([
      { matcher: 'rate_limit', hooks: [{ type: 'command', command: 'hippo stop-failure', timeout: 30 }] },
    ]);
    uninstallJsonHooks('claude-code');
    expect(hooks()?.StopFailure).toBeUndefined();
  });
});
