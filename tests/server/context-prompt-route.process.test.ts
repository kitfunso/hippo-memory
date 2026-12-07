import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { basename, join } from 'node:path';
import { adminActor, authCreate } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { USER_RULE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { sqliteStore, type HippoStore } from '../../src/entry/store-kit.js';
import type { ServerHandle } from '../../src/server.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { routeLabel, V1_ROUTES } from '../../src/surface/server/route-table.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { cleanups, holdWriteLock, keyFor, onDb, start, undoAll } from '../_helpers/store-worker-server.js';
import { heldPosts, heldTimeouts } from '../_helpers/store-call-holds.js';
import { isRecallArgs } from '../_helpers/prompt-hook-server.js';
import { JOB_CLAIM } from '../../src/store/sqlite/runtime/worker-ops.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { ageSchema, churnWal, storeFileHashes } from '../_helpers/store-file-fixtures.js';
import { initTestStore } from '../_helpers/store-template.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';
import { waitFor } from '../_helpers/wait-for.js';

afterEach(undoAll);

const HOOK_PATH = '/v1/context/prompt';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const GLOBAL_PIN = 'every reply names the file it changed';
const PROMPT = 'what does the deploy need first';
const RECALLED = 'the deploy needs a signed release tag first';
const HOOK_KEY_ONLY = 'this key opens only POST /v1/context/prompt';
const HOOK_ROUTE_ONLY = 'POST /v1/context/prompt takes only a prompt hook key';
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };
const WARM_TRIES = 6;
const WARM_GAP_MS = 300;
const HELD_RECALL_MS = 43_210;
const RECALL_READ = 'contextReads.ambientCandidates';
const READERS_OF_BOTH_STORES = 4;

interface HookPayload {
  readonly session_id: string;
  readonly prompt: string;
  readonly hook_event_name: string;
  readonly cwd?: string;
}

interface ProjectConfig {
  readonly pinnedInject?: {
    readonly promptRecall: boolean;
    readonly promptRecallThreshold?: number;
    readonly promptRecallMinShared?: number;
  };
  readonly contextProjectIsolation?: boolean;
  readonly pilot?: { readonly holdoutRateBp: number };
  readonly deliveryLedger?: { readonly enabled: boolean };
}

interface World {
  readonly base: string;
  readonly home: string;
  readonly server: ServerHandle;
  readonly hookKey: string;
}

function remember(root: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  writeEntry(root, { ...createMemory(content), ...fields });
}

function pin(root: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  remember(root, content, { pinned: true, ...fields });
}

function within(w: World, label: string): string {
  return mkdtempSync(join(w.base, `${label}-`));
}

async function mintKey(home: string, hook: boolean, tenant = 'default'): Promise<string> {
  const ctx = apiCtx(home, tenant, adminActor('test'));
  try {
    const minted = hook
      ? await authCreateHookKey(ctx, { label: 'prompt-hook' })
      : await authCreate(ctx, { label: 'member', role: 'member' });
    return minted.plaintext;
  } finally {
    await ctx.store.close();
  }
}

async function world(storeAt?: (home: string) => HippoStore): Promise<World> {
  const base = makeRoot('prompt-hook', { init: false });
  const home = makeRoot('prompt-hook-home');
  vi.stubEnv('HIPPO_HOME', home);
  pin(home, GLOBAL_PIN);
  const hookKey = await mintKey(home, true);
  return { base, home, hookKey, server: await start(home, storeAt?.(home)) };
}

function project(w: World, label: string, config?: ProjectConfig, listed = true): string {
  const { base } = makeStore(label, config ? { config } : {});
  if (listed) registerWorkspace(w.home, base);
  return base;
}

function foldsNoCase(dir: string): boolean {
  if (process.platform === 'win32') {
    spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' });
  }
  mkdirSync(join(dir, 'Repo'));
  return !existsSync(join(dir, 'repo'));
}

function payload(cwd: string, session = 's-1', prompt = PROMPT): HookPayload {
  return { session_id: session, cwd, prompt, hook_event_name: 'UserPromptSubmit' };
}

function turn(w: World, body: HookPayload, headers: Record<string, string> = {}, key = w.hookKey): Promise<Response> {
  return fetch(`${w.server.url}${HOOK_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function contextOf(res: Response): Promise<string> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  // SAFETY: a 200 from the prompt hook route is the hook envelope, asserted field by field below.
  const body = JSON.parse(text) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(body.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
  return body.hookSpecificOutput.additionalContext;
}

async function refusal(res: Response): Promise<{ status: number; text: string }> {
  return { status: res.status, text: await res.text() };
}

function ledgerRows(root: string, session: string): unknown[] {
  return onDb(root, (db) =>
    db.prepare('SELECT surface, event, block_hash FROM token_ledger WHERE session_id = ? ORDER BY id').all(session),
  );
}

function heldOpen(file: string): DatabaseSyncLike {
  const holder = new DatabaseSync(file);
  holder.prepare('SELECT count(*) FROM sqlite_master').get();
  return holder;
}

function leftAlone(end: '-wal' | '-shm'): (root: string, content: string) => void {
  return (root, content) => {
    const file = join(root, 'hippo.db');
    const holder = heldOpen(file);
    let kept: Buffer;
    try {
      pin(root, content);
      kept = readFileSync(`${file}${end}`);
    } finally {
      holder.close();
    }
    writeFileSync(`${file}${end}`, kept);
  };
}

function walAndShm(root: string, content: string): void {
  const holder = heldOpen(join(root, 'hippo.db'));
  cleanups.push(() => {
    if (holder.isOpen !== false) holder.close();
  });
  pin(root, content);
}

async function statusOf(res: Response): Promise<number> {
  await res.arrayBuffer();
  return res.status;
}

async function bookHoldout(w: World, cwd: string, session: string): Promise<void> {
  const root = join(cwd, '.hippo');
  await waitFor(
    async () => {
      expect(await statusOf(await turn(w, payload(cwd, session)))).toBe(204);
      return JSON.stringify(ledgerRows(root, session)).includes('"block_hash":"holdout"');
    },
    { what: `the holdout arm of ${session} in the ledger`, intervalMs: WARM_GAP_MS },
  );
}

function postWithoutKey(w: World, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${w.server.url}${HOOK_PATH}`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function warmLedger(w: World, cwd: string): Promise<void> {
  const statuses: number[] = [];
  for (let tries = 0; tries < WARM_TRIES && statuses.at(-1) !== 204; tries++) {
    const res = await turn(w, payload(cwd, 'warm-up'));
    await res.arrayBuffer();
    statuses.push(res.status);
    await new Promise((settle) => setTimeout(settle, WARM_GAP_MS));
  }
  expect(statuses.at(-1), `warm-up statuses ${statuses.join(', ')}`).toBe(204);
}

describe.skipIf(needsHippoDb('db'))('POST /v1/context/prompt', () => {
  it('answers a folder with no store from the global pins, then 204 while the pins stay the same', async () => {
    const w = await world();
    const cwd = within(w, 'no-store');
    await warmLedger(w, cwd);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(GLOBAL_PIN);
    await waitFor(() => ledgerRows(w.home, 's-1').length > 0, { what: 'the first turn in the ledger' });
    const again = await turn(w, payload(cwd));
    expect({ status: again.status, body: await again.text() }).toEqual({ status: 204, body: '' });
    expect(again.headers.get('cache-control')).toBe('no-store');
  });

  it('four turns at once in each of eight sessions send the pins once per session, each turn deciding after the one before is booked', async () => {
    const w = await world();
    const cwd = within(w, 'same-session');
    await warmLedger(w, cwd);
    const sessions = Array.from({ length: 8 }, (_, i) => `s-at-once-${i}`);
    const all = await Promise.all(
      sessions.flatMap((session) => Array.from({ length: 4 }, () => turn(w, payload(cwd, session)))),
    );
    await Promise.all(all.map((res) => res.arrayBuffer()));
    const events = sessions.map((session) =>
      ledgerRows(w.home, session).map((row) => JSON.stringify(row).includes('"event":"inject"')),
    );
    expect(events).toEqual(sessions.map(() => [true, false, false, false]));
    expect(all.map((res) => res.status).filter((status) => status === 200)).toHaveLength(8);
  });

  it('sends the pins again in the same session when x-claude-hippo-dedupe is off', async () => {
    const w = await world();
    const cwd = within(w, 'dedupe-off');
    const off = { 'x-claude-hippo-dedupe': 'off' };
    const first = await contextOf(await turn(w, payload(cwd), off));
    await waitFor(() => ledgerRows(w.home, 's-1').length > 0, { what: 'the first turn in the ledger' });
    expect(await contextOf(await turn(w, payload(cwd), off))).toBe(first);
  });

  it('refuses no key and a bad key with 401, and every key but the hook key with 403', async () => {
    const w = await world();
    const body = payload(within(w, 'keys'));
    expect(await postWithoutKey(w, JSON.stringify(body))).toBe(401);
    expect((await turn(w, body, {}, 'hk_invalid.deadbeef')).status).toBe(401);
    const others = [readLocalKey(w.home) ?? '', keyFor(w.home, 'default').plaintext, await mintKey(w.home, false)];
    for (const key of others) {
      const res = await refusal(await turn(w, body, {}, key));
      expect(res.status, res.text).toBe(403);
      expect(res.text).toContain(HOOK_ROUTE_ONLY);
    }
  });

  it('the hook key opens no other route, MCP included', async () => {
    const w = await world();
    const opened: string[] = [];
    const rows = V1_ROUTES.filter((r) => r.auth !== 'webhook-signature' && r.auth !== 'prompt-hook-key');
    const paths = [
      ...rows.map((r) => ({ method: r.method, path: routeLabel(r).replace(/:\w+/g, '1') })),
      { method: 'POST', path: '/mcp' },
      { method: 'GET', path: '/mcp/stream' },
    ];
    for (const { method, path } of paths) {
      const res = await fetch(`${w.server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${w.hookKey}`, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
        signal: AbortSignal.timeout(5000),
      });
      const text = await res.text();
      if (res.status !== 403 || !text.includes(HOOK_KEY_ONLY)) opened.push(`${method} ${path} -> ${res.status}`);
    }
    expect(opened).toEqual([]);
  });

  it('refuses a forwarded caller, another tenant, a bad read-only spelling and a payload with no cwd', async () => {
    const w = await world();
    const body = payload(within(w, 'refusals'));
    const forwarded = await refusal(await turn(w, body, { 'x-forwarded-for': '10.0.0.9' }));
    expect(forwarded).toEqual({ status: 403, text: expect.stringContaining('loopback-only') });
    const tenant = await refusal(await turn(w, body, { 'x-hippo-tenant': 'acme' }));
    expect(tenant).toEqual({ status: 403, text: expect.stringContaining('x-hippo-tenant') });
    const spelling = await refusal(await turn(w, body, { 'x-hippo-read-only': 'maybe' }));
    expect(spelling).toEqual({ status: 400, text: expect.stringContaining('x-hippo-read-only') });
    const noCwd = { session_id: 's-1', prompt: PROMPT, hook_event_name: 'UserPromptSubmit' };
    const missing = await refusal(await turn(w, noCwd));
    expect(missing).toEqual({ status: 400, text: expect.stringContaining('names no cwd') });
  });

  it('answers 409 for a store workspaces.json does not list, and its pins once it is listed', async () => {
    const w = await world();
    const unlisted = project(w, 'unlisted', undefined, false);
    pin(join(unlisted, '.hippo'), 'the unlisted project pin');
    const refused = await refusal(await turn(w, payload(unlisted)));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('workspaces.json does not list') });
    registerWorkspace(w.home, unlisted);
    const text = await contextOf(await turn(w, payload(unlisted, 's-2')));
    expect(text).toContain('the unlisted project pin');
    expect(text).toContain(GLOBAL_PIN);
  });

  it('a workspaces.json entry that is a junction lists the folder it points at, a cwd through it, and its new target after a move', async () => {
    const w = await world();
    const real = project(w, 'junction-target', undefined, false);
    pin(join(real, '.hippo'), 'the junction project pin');
    const link = join(within(w, 'junction'), 'linked');
    if (!trySymlink(real, link, 'junction')) return;
    writeFileSync(join(w.home, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [link] }));
    expect(await contextOf(await turn(w, payload(real)))).toContain('the junction project pin');
    expect(await contextOf(await turn(w, payload(link, 's-2')))).toContain('the junction project pin');
    const moved = project(w, 'junction-moved', undefined, false);
    pin(join(moved, '.hippo'), 'the moved junction pin');
    unlinkSync(link);
    if (!trySymlink(moved, link, 'junction')) throw new Error(`could not point ${link} at ${moved}`);
    expect((await refusal(await turn(w, payload(real, 's-3')))).status).toBe(409);
    expect(await contextOf(await turn(w, payload(moved, 's-4')))).toContain('the moved junction pin');
  });

  it('x-hippo-read-only refuses a project while workspaces.json is corrupt and leaves the file for a normal turn, each time it comes back', async () => {
    const w = await world();
    const cwd = project(w, 'corrupt-registry', undefined, false);
    const registry = join(w.home, 'workspaces.json');
    writeFileSync(registry, '{ not json');
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('read-only prompt leaves it') });
    expect(readFileSync(registry, 'utf8')).toBe('{ not json');
    expect((await refusal(await turn(w, payload(cwd, 's-2')))).status).toBe(409);
    expect(existsSync(registry)).toBe(false);
    writeFileSync(registry, '{ not json');
    const again = await refusal(await turn(w, payload(cwd, 's-3'), { 'x-hippo-read-only': '1' }));
    expect(again).toEqual({ status: 409, text: expect.stringContaining('read-only prompt leaves it') });
    expect((await refusal(await turn(w, payload(cwd, 's-4')))).status).toBe(409);
    expect(existsSync(registry)).toBe(false);
  });

  it('drops a project from a same-size workspaces.json rewrite that keeps the file times', async () => {
    const w = await world();
    const cwd = project(w, 'registry-rewrite');
    pin(join(cwd, '.hippo'), 'the rewritten registry pin');
    const registry = join(w.home, 'workspaces.json');
    const still = Math.floor(Date.now() / 1000) - 60;
    utimesSync(registry, still, still);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain('the rewritten registry pin');
    const text = readFileSync(registry, 'utf8');
    const name = basename(cwd);
    const rewritten = text.replace(name, `${name.slice(0, -1)}${name.endsWith('x') ? 'y' : 'x'}`);
    writeFileSync(registry, rewritten);
    utimesSync(registry, still, still);
    const refused = await refusal(await turn(w, payload(cwd, 's-2')));
    expect({ sameSize: rewritten.length === text.length, status: refused.status }).toEqual({
      sameSize: true,
      status: 409,
    });
  });

  it.runIf(process.platform === 'win32')(
    'answers a listed project whose store folder is spelled .Hippo on disk',
    async () => {
      const w = await world();
      const cwd = project(w, 'native-case');
      pin(join(cwd, '.hippo'), 'the native case pin');
      renameSync(join(cwd, '.hippo'), join(cwd, '.Hippo'));
      expect(await contextOf(await turn(w, payload(cwd)))).toContain('the native case pin');
    },
  );

  it('a listed project whose empty hippo.db has legacy Markdown pins gets them on its first normal turn', async () => {
    const w = await world();
    const cwd = project(w, 'legacy-pins');
    const row = { ...createMemory('the legacy markdown pin'), pinned: true };
    mkdirSync(join(cwd, '.hippo', 'episodic'), { recursive: true });
    writeFileSync(join(cwd, '.hippo', 'episodic', `${row.id}.md`), serializeEntry(row));
    expect(await contextOf(await turn(w, payload(cwd, 'legacy-1')))).toContain('the legacy markdown pin');
  });

  it('answers 409 for a listed folder whose .hippo links to a store outside it', async () => {
    const w = await world();
    const outside = project(w, 'outside-store', undefined, false);
    pin(join(outside, '.hippo'), 'the outside store pin');
    const listed = within(w, 'linked-store');
    if (!trySymlink(join(outside, '.hippo'), join(listed, '.hippo'), 'junction')) return;
    registerWorkspace(w.home, listed);
    const refused = await refusal(await turn(w, payload(listed)));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('workspaces.json does not list') });
    expect(refused.text).not.toContain('the outside store pin');
  });

  it('a nested checkout reads its own store, and a bare .hippo folder falls back to the global store', async () => {
    const w = await world();
    const outer = project(w, 'outer');
    pin(join(outer, '.hippo'), 'the outer checkout pin');
    const inner = join(outer, 'packages', 'inner');
    initTestStore(join(inner, '.hippo'));
    registerWorkspace(w.home, inner);
    pin(join(inner, '.hippo'), 'the inner checkout pin');
    const deep = join(inner, 'src');
    mkdirSync(deep);
    const innerText = await contextOf(await turn(w, payload(deep)));
    expect(innerText).toContain('the inner checkout pin');
    expect(innerText).not.toContain('the outer checkout pin');
    expect(await contextOf(await turn(w, payload(outer, 's-2')))).toContain('the outer checkout pin');
    const bare = within(w, 'bare');
    mkdirSync(join(bare, '.hippo'));
    const bareText = await contextOf(await turn(w, payload(bare, 's-3')));
    expect(bareText).toContain(GLOBAL_PIN);
    expect(existsSync(join(bare, '.hippo', 'hippo.db'))).toBe(false);
  });

  it('two projects at once each get their own pins under their own recall and isolation settings', async () => {
    const w = await world();
    const a = project(w, 'proj-a', { ...RECALL_ON, contextProjectIsolation: false });
    const b = project(w, 'proj-b', { pinnedInject: { promptRecall: false }, contextProjectIsolation: true });
    for (const [base, name] of [
      [a, 'alpha'],
      [b, 'bravo'],
    ] as const) {
      const root = join(base, '.hippo');
      pin(root, `the ${name} project pin`);
      pin(root, `the ${name} pin from another project`, { originProject: 'elsewhere' });
      remember(root, `${name}: ${RECALLED}`);
    }
    const [alpha, bravo] = await Promise.all([
      turn(w, payload(a, 's-a')).then(contextOf),
      turn(w, payload(b, 's-b')).then(contextOf),
    ]);
    expect(alpha).toContain('the alpha project pin');
    expect(alpha).toContain('the alpha pin from another project');
    expect(alpha).toContain(RECALL_HEADING);
    expect(alpha).toContain(`alpha: ${RECALLED}`);
    expect(alpha).not.toContain('bravo');
    expect(bravo).toContain('the bravo project pin');
    expect(bravo).not.toContain('the bravo pin from another project');
    expect(bravo).not.toContain(RECALL_HEADING);
    expect(bravo).not.toContain('alpha');
  });

  it('x-claude-hippo-recall off leaves the recall section out', async () => {
    const w = await world();
    const cwd = project(w, 'recall-off', RECALL_ON);
    remember(join(cwd, '.hippo'), RECALLED);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(RECALL_HEADING);
    const off = await contextOf(await turn(w, payload(cwd, 's-2'), { 'x-claude-hippo-recall': 'off' }));
    expect(off).toContain(GLOBAL_PIN);
    expect(off).not.toContain(RECALL_HEADING);
  });

  it('a late recall falls back to the pins and pauses recall for the next turns', async () => {
    const w = await world();
    const cwd = project(w, 'late-recall', RECALL_ON);
    remember(join(cwd, '.hippo'), RECALLED);
    expect(await contextOf(await turn(w, payload(cwd, 's-0')))).toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '0');
    const late = await contextOf(await turn(w, payload(cwd, 's-1')));
    expect(late).toContain(GLOBAL_PIN);
    expect(late).not.toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '4000');
    const paused = await contextOf(await turn(w, payload(cwd, 's-2')));
    expect(paused).toContain(GLOBAL_PIN);
    expect(paused).not.toContain(RECALL_HEADING);
  });

  it('answers the first prompt after start while a writer holds both store locks', async () => {
    const w = await world();
    const cwd = project(w, 'locked');
    pin(join(cwd, '.hippo'), 'the locked project pin');
    const locks = [holdWriteLock(w.home), holdWriteLock(join(cwd, '.hippo'))];
    const text = await contextOf(await turn(w, payload(cwd)));
    for (const lock of locks) lock.release();
    expect(text).toContain('the locked project pin');
    expect(text).toContain(GLOBAL_PIN);
  });

  it('a cold project store answers every turn while another process keeps writing to its WAL', async () => {
    const w = await world();
    const cwd = project(w, 'wal-churn');
    pin(join(cwd, '.hippo'), 'the churned project pin');
    await churnWal(join(cwd, '.hippo'), 4000);
    for (const session of ['s-1', 's-2', 's-3', 's-4', 's-5']) {
      expect(await contextOf(await turn(w, payload(cwd, session)))).toContain('the churned project pin');
    }
  });

  it('x-hippo-read-only on a closed store gives the same answer, leaves hippo.db byte for byte and makes no -wal or -shm', async () => {
    const w = await world();
    const cwd = project(w, 'read-only', RECALL_ON);
    const root = join(cwd, '.hippo');
    pin(root, 'the read-only project pin');
    remember(root, RECALLED);
    const before = storeFileHashes(root);
    expect(before).toMatchObject({ 'hippo.db-wal': null, 'hippo.db-shm': null });
    const ro = { 'x-hippo-read-only': '1' };
    const first = await contextOf(await turn(w, payload(cwd, 'ro-0'), ro));
    expect(first).toContain('the read-only project pin');
    expect(first).toContain(RECALL_HEADING);
    for (const session of ['ro-1', 'ro-2', 'ro-1']) {
      expect(await contextOf(await turn(w, payload(cwd, session), ro))).toBe(first);
    }
    expect(storeFileHashes(root)).toEqual(before);
    expect(await contextOf(await turn(w, payload(cwd, 'rw-1')))).toBe(first);
  });

  it('x-hippo-read-only answers 409 for a store with an older schema and leaves it unmigrated', async () => {
    const w = await world();
    const cwd = project(w, 'read-only-old');
    const root = join(cwd, '.hippo');
    pin(root, 'the old store pin');
    ageSchema(root);
    const before = storeFileHashes(root);
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('older than this hippo') });
    expect(storeFileHashes(root)).toEqual(before);
  });

  it('x-hippo-read-only leaves the store folder with the same files, and is busy with one of -wal and -shm alone', async () => {
    const w = await world();
    const states = [
      ['closed', (root: string, content: string) => pin(root, content), 200],
      ['wal-alone', leftAlone('-wal'), 503],
      ['shm-alone', leftAlone('-shm'), 503],
      ['wal-and-shm', walAndShm, 200],
    ] as const;
    for (const [label, lay, status] of states) {
      const cwd = project(w, `read-only-${label}`);
      const root = join(cwd, '.hippo');
      lay(root, `the ${label} pin`);
      const before = readdirSync(root).sort();
      const res = await refusal(await turn(w, payload(cwd, `ro-${label}`), { 'x-hippo-read-only': '1' }));
      expect(res.status, `${label}: ${res.text}`).toBe(status);
      if (status === 200) expect(res.text, label).toContain(`the ${label} pin`);
      expect(readdirSync(root).sort(), label).toEqual(before);
    }
  });

  it('x-hippo-read-only answers 409 for an older schema before the holdout can answer 204', async () => {
    const w = await world();
    const cwd = project(w, 'read-only-old-held', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the old held pin');
    ageSchema(root);
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('older than this hippo') });
  });

  it('a session id another tenant booked into the holdout does not hold this tenant out', async () => {
    const w = await world();
    const cwd = project(w, 'tenants', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the acme project pin', { tenantId: 'acme' });
    await bookHoldout(w, cwd, 's-shared');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: 1 } }));
    const acme = await mintKey(w.home, true, 'acme');
    const text = await contextOf(await turn(w, payload(cwd, 's-shared'), { 'x-hippo-tenant': 'acme' }, acme));
    expect(text).toContain('the acme project pin');
  });

  it('a server on a project store answers its own folder and refuses another listed folder with 403', async () => {
    const w = await world();
    const own = project(w, 'served');
    const other = project(w, 'not-served');
    const ownRoot = join(own, '.hippo');
    pin(ownRoot, 'the served project pin');
    pin(join(other, '.hippo'), 'the other project pin');
    const served = { ...w, server: await start(ownRoot), hookKey: await mintKey(ownRoot, true) };
    expect(await contextOf(await turn(served, payload(own)))).toContain('the served project pin');
    const refused = await refusal(await turn(served, payload(other, 's-2')));
    expect(refused).toEqual({ status: 403, text: expect.stringContaining('only a server on the global store') });
    expect(refused.text).not.toContain('the other project pin');
  });

  it('a server started through a folder link refuses the link once it points at another store, and books nothing in either', async () => {
    const w = await world();
    const own = project(w, 'served-start');
    const other = project(w, 'served-moved-to');
    const link = join(within(w, 'served-link'), 'linked');
    if (!trySymlink(own, link, 'junction')) return;
    pin(join(own, '.hippo'), 'the served project pin');
    pin(join(other, '.hippo'), 'the other project pin');
    const served = {
      ...w,
      server: await start(join(link, '.hippo')),
      hookKey: await mintKey(join(own, '.hippo'), true),
    };
    expect(await contextOf(await turn(served, payload(own)))).toContain('the served project pin');
    unlinkSync(link);
    expect(trySymlink(other, link, 'junction')).toBe(true);
    const refused = await refusal(await turn(served, payload(link, 's-2')));
    expect(refused.status, refused.text).toBe(403);
    expect(refused.text).not.toContain('the other project pin');
    expect([ledgerRows(join(own, '.hippo'), 's-2'), ledgerRows(join(other, '.hippo'), 's-2')]).toEqual([[], []]);
  });

  it('a global server started through a HIPPO_HOME link answers a folder with no store from that store after the link moves', async () => {
    const home = makeRoot('prompt-hook-linked-home');
    const moved = makeRoot('prompt-hook-moved-home');
    const link = join(makeRoot('prompt-hook-home-link', { init: false }), 'home');
    if (!trySymlink(home, link, 'junction')) return;
    vi.stubEnv('HIPPO_HOME', link);
    pin(home, GLOBAL_PIN);
    pin(moved, 'the moved home pin');
    const base = makeRoot('prompt-hook', { init: false });
    const w: World = { base, home, hookKey: await mintKey(home, true), server: await start(link) };
    unlinkSync(link);
    expect(trySymlink(moved, link, 'junction')).toBe(true);
    const text = await contextOf(await turn(w, payload(within(w, 'no-store'))));
    expect(text).toContain(GLOBAL_PIN);
    expect(text).not.toContain('the moved home pin');
  });

  it('a project server keeps the global pins of the home it started with after the HIPPO_HOME link moves', async () => {
    const w = await world();
    const own = project(w, 'served-home-moves');
    const ownRoot = join(own, '.hippo');
    const moved = makeRoot('prompt-hook-moved-home');
    pin(moved, 'the moved home pin');
    const link = join(within(w, 'home-link'), 'home');
    if (!trySymlink(w.home, link, 'junction')) return;
    vi.stubEnv('HIPPO_HOME', link);
    const served = { ...w, server: await start(ownRoot), hookKey: await mintKey(ownRoot, true) };
    unlinkSync(link);
    expect(trySymlink(moved, link, 'junction')).toBe(true);
    const text = await contextOf(await turn(served, payload(own)));
    expect(text).toContain(GLOBAL_PIN);
    expect(text).not.toContain('the moved home pin');
  });

  it.skipIf(process.platform === 'win32')(
    'a server on a folder named with a backslash refuses the folder whose path reads the same with slashes',
    async () => {
      const w = await world();
      const parent = within(w, 'posix-names');
      const named = join(parent, 'a\\b');
      const nested = join(parent, 'a', 'b');
      for (const dir of [named, nested]) {
        initTestStore(join(dir, '.hippo'));
        registerWorkspace(w.home, dir);
      }
      pin(join(named, '.hippo'), 'the backslash folder pin');
      pin(join(nested, '.hippo'), 'the nested folder pin');
      const served = {
        ...w,
        server: await start(join(named, '.hippo')),
        hookKey: await mintKey(join(named, '.hippo'), true),
      };
      expect(await contextOf(await turn(served, payload(named)))).toContain('the backslash folder pin');
      const refused = await refusal(await turn(served, payload(nested, 's-2')));
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).not.toContain('the nested folder pin');
    },
  );

  it('a server on a project store refuses the folder whose name differs from its own only in case', async ({
    skip,
  }) => {
    const w = await world();
    const parent = within(w, 'case-names');
    skip(!foldsNoCase(parent), 'this folder folds case in its names');
    const [upper, lower] = [join(parent, 'Repo'), join(parent, 'repo')];
    for (const dir of [upper, lower]) {
      initTestStore(join(dir, '.hippo'));
      registerWorkspace(w.home, dir);
    }
    pin(join(upper, '.hippo'), 'the upper-case folder pin');
    pin(join(lower, '.hippo'), 'the lower-case folder pin');
    const served = {
      ...w,
      server: await start(join(upper, '.hippo')),
      hookKey: await mintKey(join(upper, '.hippo'), true),
    };
    expect(await contextOf(await turn(served, payload(upper)))).toContain('the upper-case folder pin');
    const refused = await refusal(await turn(served, payload(lower, 's-2')));
    expect(refused.status, refused.text).toBe(403);
    expect(refused.text).not.toContain('the upper-case folder pin');
  });

  it('a store with its own key lookup keeps it for the hook key', async () => {
    const w = await world((home) => ({ ...sqliteStore(home), findApiKey: async () => null }));
    const refused = await refusal(await turn(w, payload(within(w, 'custom-auth'))));
    expect(refused.status, refused.text).toBe(401);
  });

  it('a folder that gets its own store after a first turn reads as its own project from then on', async () => {
    const w = await world();
    const folder = within(w, 'late-init');
    const cwd = join(folder, 'src');
    mkdirSync(cwd);
    expect(await statusOf(await turn(w, payload(cwd, 's-1')))).toBe(200);
    const root = join(folder, '.hippo');
    initTestStore(root);
    registerWorkspace(w.home, folder);
    pin(root, 'the late project pin');
    pin(root, 'the late pin from another project', { originProject: 'elsewhere' });
    const text = await contextOf(await turn(w, payload(cwd, 's-2')));
    expect(text).toContain('the late project pin');
    expect(text).not.toContain('the late pin from another project');
  });

  it('a session booked into the holdout stays there after the rate drops, read-only or not, and a new session gets the pins', async () => {
    const w = await world();
    const cwd = project(w, 'held', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the held project pin');
    await bookHoldout(w, cwd, 's-held');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: 1 } }));
    expect(await statusOf(await turn(w, payload(cwd, 's-held')))).toBe(204);
    expect(await statusOf(await turn(w, payload(cwd, 's-held'), { 'x-hippo-read-only': '1' }))).toBe(204);
    expect(await contextOf(await turn(w, payload(cwd, 's-new')))).toContain('the held project pin');
  });

  it('with the delivery ledger on, a recalled row in the answer is booked as emitted prompt recall', async () => {
    const w = await world();
    const cwd = project(w, 'delivery', { ...RECALL_ON, deliveryLedger: { enabled: true } });
    const root = join(cwd, '.hippo');
    const recalled = createMemory(RECALLED);
    writeEntry(root, recalled);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(RECALLED);
    const candidates = (): unknown[] =>
      onDb(root, (db) =>
        db
          .prepare(
            `SELECT e.prompt_recall, c.pool, c.outcome FROM delivery_candidates c
             JOIN delivery_events e ON e.id = c.event_id WHERE c.memory_id = ?`,
          )
          .all(recalled.id),
      );
    await waitFor(() => candidates().length > 0, { what: 'the recalled row in the delivery ledger' });
    expect(candidates()).toEqual([{ prompt_recall: 1, pool: 'prompt-recall', outcome: 'emitted' }]);
  });

  it('with the delivery ledger on, a user rule the hook block leaves out is not booked as emitted', async () => {
    const w = await world();
    const cwd = project(w, 'delivery-rule', { deliveryLedger: { enabled: true } });
    const root = join(cwd, '.hippo');
    const ruleFields: Partial<MemoryEntry> = {
      pinned: true,
      source: 'capture',
      confidence: 'observed',
      tags: [USER_RULE_TAG],
      scope: null,
    };
    const rule = { ...createMemory('the user rule the hook block leaves out'), ...ruleFields };
    const kept = { ...createMemory('the delivered project pin'), pinned: true };
    writeEntry(root, rule);
    writeEntry(root, kept);
    const text = await contextOf(await turn(w, payload(cwd)));
    expect(text).toContain('the delivered project pin');
    expect(text).not.toContain('the user rule the hook block leaves out');
    const outcomes = (id: string): unknown[] =>
      onDb(root, (db) => db.prepare('SELECT outcome, reason FROM delivery_candidates WHERE memory_id = ?').all(id));
    await waitFor(() => outcomes(kept.id).length > 0, { what: 'the delivered pin in the delivery ledger' });
    expect(outcomes(kept.id)).toEqual([{ outcome: 'emitted', reason: null }]);
    expect(outcomes(rule.id)).toEqual([{ outcome: 'rejected', reason: 'render-omitted' }]);
  });

  it('a late recall with both readers busy gives up its reader jobs, and each turn still gets its pins', async () => {
    const w = await world();
    const cwd = project(w, 'busy-readers', RECALL_ON);
    const root = join(cwd, '.hippo');
    pin(root, 'the busy project pin');
    remember(root, RECALLED);
    expect(await contextOf(await turn(w, payload(cwd, 's-0')))).toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(HELD_RECALL_MS));
    const budgets = heldTimeouts(HELD_RECALL_MS);
    const reads = heldPosts((job) => job.op === RECALL_READ && isRecallArgs(job.args));
    const answered = Promise.all([1, 2, 3, 4].map(async (n) => contextOf(await turn(w, payload(cwd, `s-${n}`)))));
    await waitFor(() => reads.heldWorkers() === READERS_OF_BOTH_STORES, { what: 'a recall read on every reader' });
    budgets.fire();
    for (const text of await answered) {
      expect(text).toContain('the busy project pin');
      expect(text).not.toContain(RECALL_HEADING);
    }
    const claims = reads.held.map(({ job }) => job.startClaim && Atomics.load(new Int32Array(job.startClaim), 0));
    expect(claims).toEqual(reads.held.map(() => JOB_CLAIM.dropped));
  });
});
