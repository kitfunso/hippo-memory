import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { blockHash, estimateTokens } from '../../src/base/util/token-text.js';
import type { ServerHandle } from '../../src/server.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { onDb, start, undoAll } from '../_helpers/store-worker-server.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { initTestStore } from '../_helpers/store-template.js';
import { waitFor } from '../_helpers/wait-for.js';

afterEach(undoAll);

const HOOK_ARGS = ['context', '--pinned-only', '--format', 'additional-context'];
const MEMORY_HEADING = '## Project Memory';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const SPAWN_MS = 20_000;
const WARM_TRIES = 6;
const WARM_GAP_MS = 300;
const PROJECTS = ['acme/app', 'acme/rules-only', 'acme/full'] as const;
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };
const SESSION_VARS = [
  'HIPPO_TENANT',
  'HIPPO_SCOPE',
  'GSTACK_SKILL',
  'OPENCLAW_SKILL',
  'HIPPO_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'HIPPO_API_KEY',
  'HIPPO_REQUIRE_SERVER',
  'HIPPO_READ_ONLY',
  'CLAUDE_HIPPO_RECALL',
  'CLAUDE_HIPPO_DEDUPE',
  'HIPPO_PROMPT_RECALL_MS',
];
const USER_RULE: Partial<MemoryEntry> = {
  pinned: true,
  source: 'capture',
  confidence: 'observed',
  tags: ['from-user'],
  scope: null,
};

interface HookPayload {
  readonly session_id: string;
  readonly prompt: string;
  readonly hook_event_name: string;
  readonly cwd?: string;
}

interface TurnOpts {
  readonly recallOff?: boolean;
  readonly dedupeOff?: boolean;
  readonly scope?: string;
  readonly lateRecall?: boolean;
}

interface Side {
  readonly base: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

interface HookPieces {
  readonly text: string;
  readonly staticText: string;
  readonly recallText: string;
}

interface Route {
  readonly side: Side;
  readonly server: ServerHandle;
  readonly key: string;
}

interface LedgerRow {
  readonly surface: string;
  readonly event: string;
  readonly tokens: number;
  readonly block_hash: string | null;
}

let template: string;

function seed(root: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  writeEntry(root, { ...createMemory(content), ...fields });
}

function buildTemplate(): string {
  const base = makeRoot('parity-template', { init: false });
  const home = join(base, 'home');
  initTestStore(home);
  seed(home, 'every reply names the file it changed', { pinned: true });
  const app = join(base, 'acme', 'app', '.hippo');
  initTestStore(app);
  writeFileSync(join(app, 'config.json'), JSON.stringify(RECALL_ON));
  seed(app, 'never push to master without a review', USER_RULE);
  seed(app, 'the billing service runs on port 8443', { pinned: true });
  seed(app, 'migrations go through the expand and contract steps', { pinned: true });
  seed(app, 'the deploy needs a signed release tag first');
  seed(app, 'the deploy needs the staging smoke test first');
  const rulesOnly = join(base, 'acme', 'rules-only', '.hippo');
  initTestStore(rulesOnly);
  seed(rulesOnly, 'answer in plain words with no tables', USER_RULE);
  const full = join(base, 'acme', 'full', '.hippo');
  initTestStore(full);
  for (let i = 0; i < 40; i++) {
    const scope = i % 2 === 0 ? 'scope:review' : 'scope:ship';
    const words = `the ${scope.slice(6)} checklist step ${i} asks for a named owner, a written rollback and a check`;
    seed(full, `${words} that a second person runs before the change goes out to every region`, {
      pinned: true,
      tags: [scope],
    });
  }
  mkdirSync(join(base, 'loose'));
  return base;
}

function sessionFreeEnv(home: string, user: string): NodeJS.ProcessEnv {
  const dropped = new Set(SESSION_VARS);
  const kept = Object.entries(process.env).filter(([name]) => !dropped.has(name.toUpperCase()));
  return {
    ...Object.fromEntries(kept),
    HIPPO_HOME: home,
    HOME: user,
    USERPROFILE: user,
    APPDATA: join(user, 'AppData', 'Roaming'),
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
}

function side(label: string): Side {
  const base = makeRoot(`parity-${label}`, { init: false });
  cpSync(template, base, { recursive: true });
  const home = join(base, 'home');
  for (const folder of PROJECTS) registerWorkspace(home, join(base, folder));
  const user = join(base, 'user');
  mkdirSync(user);
  return { base, home, env: sessionFreeEnv(home, user) };
}

function contextText(stdout: string): string {
  const out = stdout.trim();
  if (out === '') return '';
  const doc: { hookSpecificOutput?: { additionalContext?: string } } = JSON.parse(out);
  return doc.hookSpecificOutput?.additionalContext ?? '';
}

function joined(staticText: string, recallText: string): string {
  if (!recallText) return staticText;
  return staticText ? `${staticText}\n\n${recallText}` : recallText;
}

class PythonHook {
  readonly #seen = new Map<string, string>();
  readonly #statics = new Map<string, string>();
  #paused = false;

  constructor(readonly side: Side) {}

  reset(session: string): void {
    this.#seen.set(session, '');
  }

  async turn(folder: string, body: HookPayload, opts: TurnOpts = {}): Promise<HookPieces> {
    const cwd = join(this.side.base, folder);
    const env: NodeJS.ProcessEnv = { ...this.side.env, CLAUDE_CODE_SESSION_ID: body.session_id };
    if (opts.scope !== undefined) env['HIPPO_SCOPE'] = opts.scope;
    const staticText = await this.#static(cwd, env, opts.scope ?? '');
    const unsent = staticText && !this.#alreadySent(body.session_id, staticText, opts) ? staticText : '';
    const recallText = await this.#recall(cwd, env, body, opts);
    return { text: joined(unsent, recallText), staticText, recallText };
  }

  async #static(cwd: string, env: NodeJS.ProcessEnv, scope: string): Promise<string> {
    const key = `${cwd}\0${scope}`;
    const cached = this.#statics.get(key);
    if (cached !== undefined) return cached;
    const block = contextText(await hookStdout(cwd, env, ''));
    const cut = block.indexOf(MEMORY_HEADING);
    const text = cut > 0 ? block.slice(cut) : block;
    this.#statics.set(key, text);
    return text;
  }

  #alreadySent(session: string, text: string, opts: TurnOpts): boolean {
    if (!session || opts.dedupeOff) return false;
    const seen = this.#seen.get(session);
    if (seen === undefined) return false;
    if (seen === text) return true;
    this.#seen.set(session, text);
    return false;
  }

  async #recall(cwd: string, env: NodeJS.ProcessEnv, body: HookPayload, opts: TurnOpts): Promise<string> {
    if (!body.prompt.trim() || opts.recallOff || this.#paused) return '';
    if (opts.lateRecall) {
      this.#paused = true;
      return '';
    }
    const text = contextText(await hookStdout(cwd, env, JSON.stringify({ ...body, cwd })));
    const cut = text.indexOf(RECALL_HEADING);
    return cut >= 0 ? text.slice(cut).trim() : '';
  }
}

async function hookStdout(cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<string> {
  const ran = await hippoRunAsync(HOOK_ARGS, { cwd, env, input, timeout: SPAWN_MS });
  expect(ran.status, ran.stderr).toBe(0);
  return ran.stdout;
}

async function routeOn(target: Side): Promise<Route> {
  vi.stubEnv('HIPPO_HOME', target.home);
  const ctx = apiCtx(target.home, 'default', adminActor('test'));
  const key = (await authCreateHookKey(ctx, { label: 'parity' })).plaintext;
  await ctx.store.close();
  return { side: target, key, server: await start(target.home) };
}

async function routeTurn(r: Route, folder: string, body: HookPayload, opts: TurnOpts = {}): Promise<string> {
  const headers = new Headers({ authorization: `Bearer ${r.key}`, 'content-type': 'application/json' });
  if (opts.recallOff) headers.set('x-claude-hippo-recall', 'off');
  if (opts.dedupeOff) headers.set('x-claude-hippo-dedupe', 'off');
  if (opts.scope !== undefined) headers.set('x-hippo-scope', opts.scope);
  if (opts.lateRecall) vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '0');
  const res = await fetch(`${r.server.url}/v1/context/prompt`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, cwd: join(r.side.base, folder) }),
  });
  if (opts.lateRecall) vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '4000');
  const text = await res.text();
  if (res.status === 204) return '';
  expect(res.status, text).toBe(200);
  // SAFETY: a 200 from the prompt hook route is the hook envelope.
  return (JSON.parse(text) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
    .additionalContext;
}

async function warm(r: Route, folder: string): Promise<void> {
  const statuses: number[] = [];
  for (let tries = 0; tries < WARM_TRIES && statuses.at(-1) !== 204; tries++) {
    const res = await fetch(`${r.server.url}/v1/context/prompt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload('warm-up', ''), cwd: join(r.side.base, folder) }),
    });
    await res.arrayBuffer();
    statuses.push(res.status);
    await new Promise((settle) => setTimeout(settle, WARM_GAP_MS));
  }
  expect(statuses.at(-1), `warm-up statuses ${statuses.join(', ')}`).toBe(204);
}

function payload(session: string, prompt: string): HookPayload {
  return { session_id: session, prompt, hook_event_name: 'UserPromptSubmit' };
}

function ledgerOf(root: string, session: string): LedgerRow[] {
  const sql = 'SELECT surface, event, tokens, block_hash FROM token_ledger WHERE session_id = ? ORDER BY id';
  // SAFETY: node:sqlite answers each row as a plain column-keyed object, and the SELECT names the LedgerRow columns.
  return onDb(root, (db) => db.prepare(sql).all(session) as LedgerRow[]);
}

function rowsFor(pieces: HookPieces, sentStatic: boolean): LedgerRow[] {
  const row = (surface: string, event: string, text: string): LedgerRow => ({
    surface,
    event,
    tokens: estimateTokens(text),
    block_hash: blockHash(text),
  });
  return [
    ...(pieces.staticText ? [row('hook', sentStatic ? 'inject' : 'skip', pieces.staticText)] : []),
    ...(pieces.recallText ? [row('hook_recall', 'inject', pieces.recallText)] : []),
  ];
}

interface Series {
  readonly py: PythonHook;
  readonly route: Route;
  readonly folder: string;
  readonly session: string;
  readonly booked: LedgerRow[];
}

async function stepBoth(
  series: Series,
  prompt: string,
  sendsStatic: boolean,
  opts: TurnOpts = {},
): Promise<HookPieces> {
  const body = payload(series.session, prompt);
  const python = await series.py.turn(series.folder, body, opts);
  const routed = await routeTurn(series.route, series.folder, body, opts);
  expect(routed).toBe(joined(sendsStatic ? python.staticText : '', python.recallText));
  series.booked.push(...rowsFor(python, sendsStatic));
  const root = storeRootOf(series);
  await waitFor(() => ledgerOf(root, series.session).length >= series.booked.length, {
    what: `${series.booked.length} ledger rows for ${series.session}`,
  });
  return python;
}

function storeRootOf(series: Series): string {
  return series.folder === 'loose' ? series.route.side.home : join(series.route.side.base, series.folder, '.hippo');
}

function unpinGlobal(target: Side): void {
  onDb(target.home, (db) => db.exec('UPDATE memories SET pinned = 0'));
}

async function seriesOn(folder: string, session: string, prepare = (_target: Side): void => {}): Promise<Series> {
  const cli = side('cli');
  const routed = side('route');
  prepare(cli);
  prepare(routed);
  const py = new PythonHook(cli);
  const route = await routeOn(routed);
  await warm(route, folder);
  py.reset(session);
  return { py, route, folder, session, booked: [] };
}

beforeAll(() => {
  template = buildTemplate();
});

describe.skipIf(needsHippoDb('db'))('POST /v1/context/prompt against the installed Python hook over the CLI', () => {
  it('a mixed turn, then recall-only turns past turn 10, where the ledger sends the pins once more', async () => {
    const series = await seriesOn('acme/app', 'parity-1');
    const first = await stepBoth(series, 'what does the deploy need first', true);
    expect(first.staticText).toContain('the billing service runs on port 8443');
    expect(first.staticText).not.toContain('never push to master');
    expect(first.recallText).toContain('the deploy needs a signed release tag first');
    for (let turn = 2; turn <= 11; turn++) {
      const python = await stepBoth(series, `what does the deploy need first, try ${turn}`, false);
      expect(python.text).toBe(python.recallText);
    }
    const refresh = await stepBoth(series, 'what does the deploy need first, try 12', true);
    expect(refresh.text).toBe(refresh.recallText);
    expect(ledgerOf(storeRootOf(series), series.session)).toEqual(series.booked);
  });

  it('a compaction, recall off, dedupe off, a late recall and the pause after it', async () => {
    const series = await seriesOn('acme/app', 'parity-2');
    const ask = 'what does the deploy need first';
    await stepBoth(series, ask, true);
    const compact = JSON.stringify({ session_id: series.session, source: 'compact', hook_event_name: 'SessionStart' });
    const cwd = join(series.route.side.base, series.folder);
    const resumed = await hippoRunAsync(['compact-resume'], {
      cwd,
      env: series.route.side.env,
      input: compact,
      timeout: SPAWN_MS,
    });
    expect(resumed.status, resumed.stderr).toBe(0);
    series.py.reset(series.session);
    series.booked.push({ surface: 'hook', event: 'reset', tokens: 0, block_hash: null });
    const afterCompact = await stepBoth(series, ask, true);
    expect(afterCompact.text).toBe(joined(afterCompact.staticText, afterCompact.recallText));
    const recallOff = await stepBoth(series, ask, false, { recallOff: true });
    expect(recallOff.text).toBe('');
    const dedupeOff = await stepBoth(series, ask, true, { dedupeOff: true });
    expect(dedupeOff.text).toBe(joined(dedupeOff.staticText, dedupeOff.recallText));
    const late = await stepBoth(series, ask, true, { dedupeOff: true, lateRecall: true });
    expect(late.text).toBe(late.staticText);
    const paused = await stepBoth(series, ask, true, { dedupeOff: true });
    expect(paused.text).toBe(paused.staticText);
    expect(ledgerOf(storeRootOf(series), series.session)).toEqual(series.booked);
  });

  it('a folder with no store, and a full static budget with and without an active scope', async () => {
    const loose = await seriesOn('loose', 'parity-3');
    const fromGlobal = await stepBoth(loose, 'what does the deploy need first', true);
    expect(fromGlobal.staticText).toContain('every reply names the file it changed');
    const full = { ...loose, folder: 'acme/full', session: 'parity-4', booked: [] };
    await warm(full.route, full.folder);
    const unscoped = await stepBoth(full, 'which checklist step comes next', true, { dedupeOff: true });
    const scoped = await stepBoth(full, 'which checklist step comes next', true, { dedupeOff: true, scope: 'review' });
    const reviewPins = (text: string): number => text.split('the review checklist').length - 1;
    expect(reviewPins(scoped.staticText)).toBe(20);
    expect(reviewPins(unscoped.staticText)).toBeLessThan(20);
    for (const done of [loose, full]) {
      expect(ledgerOf(storeRootOf(done), done.session)).toEqual(done.booked);
    }
  });

  it('rules with no pins anywhere in reach keep the rules block whole', async () => {
    const rules = await seriesOn('acme/rules-only', 'parity-5', unpinGlobal);
    const rulesOnly = await stepBoth(rules, 'what does the deploy need first', true);
    expect(rulesOnly.staticText).toContain('answer in plain words with no tables');
    expect(rulesOnly.staticText).not.toContain(MEMORY_HEADING);
    expect(ledgerOf(storeRootOf(rules), rules.session)).toEqual(rules.booked);
  });
});
