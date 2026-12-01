// promptHookContext answers a store-less laptop's per-prompt hook with the bytes the local hook would print.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { adminActor } from '../../src/api/index.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { MAX_ID_LEN } from '../../src/base/util/limits.js';
import { hashArm } from '../../src/base/session/pilot-arm.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { buildPromptHookContext, type PromptHookOptions } from '../../src/api/prompt-hook.js';
import type { LedgerTurn } from '../../src/base/ports/store.js';
import { HIPPO_PINNED_INJECT_COMMAND } from '../../src/surface/hooks-install/rules/shared.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { runModuleScript } from '../_helpers/run-module-script.js';
import { blockHash } from '../../src/base/util/token-text.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const REPO = path.resolve(__dirname, '..', '..');
// The command Claude Code runs on every prompt, so a change to its flags fails the parity case below.
const HOOK_ARGS = HIPPO_PINNED_INJECT_COMMAND.split(' ').slice(1);

// The env inputs a direct call cannot see are dropped from the CLI side.
const CLI_ENV: NodeJS.ProcessEnv = { ...process.env };
for (const name of [
  'HIPPO_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'HIPPO_SCOPE',
  'GSTACK_SKILL',
  'OPENCLAW_SKILL',
  'HIPPO_TENANT',
]) {
  delete CLI_ENV[name];
}

interface LedgerRow {
  session_id: string | null;
  tenant_id: string;
  surface: string;
  event: string;
  items: number;
  block_hash: string | null;
}
type HookPayload = { session_id: string; prompt?: string; hook_event_name?: string; agent_id?: string };

let tmp: string;

beforeEach(() => {
  tmp = makeRoot('prompt-hook', { init: false });
  // An empty global store on both sides, so neither the CLI nor the call mixes in a real one.
  vi.stubEnv('HIPPO_HOME', path.join(tmp, 'global'));
});

/** A project folder with its own `.hippo` store; a rate writes the store's pilot config. */
function makeProject(dir: string, rateBp: number | null = null): string {
  const store = path.join(dir, '.hippo');
  fs.mkdirSync(store, { recursive: true });
  initTestStore(store);
  if (rateBp !== null) {
    fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: rateBp } }));
  }
  return store;
}

function pin(store: string, content: string, origin: string): void {
  writeEntry(store, { ...createMemory(content), pinned: true, originProject: origin });
}

const ctxFor = (store: string): FullContext => apiCtx(store, 'default', adminActor('prompt-hook-test'));

function refusingDelivery(ctx: FullContext): FullContext {
  const { reach } = ctx;
  if (reach?.ledger === undefined) throw new Error('apiCtx gives a reach with the store as its ledger home');
  const { ledger } = reach.ledger;
  const refusing = {
    ...ledger,
    recordTurn: (turn: LedgerTurn) =>
      turn.delivery === undefined ? ledger.recordTurn(turn) : Promise.reject(new Error('refused')),
  };
  return { ...ctx, reach: { ...reach, ledger: { ...reach.ledger, ledger: refusing } } };
}

function ledger(store: string, where: string): LedgerRow[] {
  const db = openHippoDb(store);
  try {
    // SAFETY: the SELECT names exactly the columns of LedgerRow.
    return db
      .prepare(
        `SELECT session_id, tenant_id, surface, event, items, block_hash FROM token_ledger WHERE ${where} ORDER BY id`,
      )
      .all() as LedgerRow[];
  } finally {
    closeHippoDb(db);
  }
}

function localHook(projectDir: string, payload: HookPayload): string {
  const r = hippoRun(HOOK_ARGS, {
    cwd: projectDir,
    env: { ...CLI_ENV, HIPPO_HOME: path.join(tmp, 'global') },
    input: JSON.stringify(payload),
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

/** A session id whose hash arm is `arm` at `rate`, so a rate-driven case never depends on luck. */
function sessionFor(arm: 'hippo' | 'holdout', rate: number): string {
  for (let i = 0; ; i++) if (hashArm(`s-${i}`, rate) === arm) return `s-${i}`;
}

const PROJECT_P = { name: 'p', legacyName: 'p' };
const BLOCK_HASH_RE = /^[0-9a-f]{16}$/;
const NOTHING = { stdout: '', staticHash: null };

describe('promptHookContext', () => {
  it('prints the bytes the local hook prints for the same store, project and session', async () => {
    const cliProj = path.join(tmp, 'cli', 'proj');
    // A project file id plus an origin remote, so rows filed under the remote id reach the call only as an alias.
    // Written before the store, whose set-up caches this folder's identity in-process.
    fs.mkdirSync(path.join(cliProj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(cliProj, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/proj.git\n');
    fs.writeFileSync(path.join(cliProj, '.hippo-project.json'), JSON.stringify({ id: 'acme-proj' }));
    const cliStore = makeProject(cliProj);
    pin(cliStore, 'PINNED: always check the rollback plan before deploy', 'proj');
    pin(cliStore, 'PINNED: the remote-named rows still reach this checkout', 'github.com/acme/proj');
    pin(cliStore, 'PINNED: the other team rotates the handshake key', 'other');
    writeEntry(cliStore, {
      ...createMemory(
        'Kafka consumers in the billing service must be paused with kafka-pause.sh before a schema migration',
      ),
      originProject: 'proj',
    });
    for (let i = 0; i < 7; i++) {
      writeEntry(cliStore, {
        ...createMemory(
          `Release train ${i}: the payments worker on port 80${i}1 drains for 90 seconds before the cutover`,
        ),
        originProject: 'proj',
      });
    }
    saveActiveTaskSnapshot(cliStore, 'default', {
      task: 'ship',
      summary: 'half done',
      nextStep: 'run tests',
      sessionId: 'parity',
    });
    // Copied before either side runs: the first prompt of a session must not see the other side's ledger rows.
    const srvStore = path.join(tmp, 'srv', 'proj', '.hippo');
    copyTree(cliStore, srvStore);

    // A prompt swaps the recent-5 backfill for prompt recall, so one session takes each path.
    const withPrompt: HookPayload = {
      session_id: 'parity',
      prompt: 'how do we pause the kafka consumers for the billing migration',
      hook_event_name: 'UserPromptSubmit',
    };
    const noPrompt: HookPayload = { session_id: 'parity-recent', hook_event_name: 'UserPromptSubmit' };
    const expected = [localHook(cliProj, withPrompt), localHook(cliProj, noPrompt)];
    expect(expected[0]).toContain('Active Task Snapshot');
    expect(expected[0]).toContain('Prompt-Relevant Memory');
    expect(expected[1]).toContain('Release train');
    // 'parity' saved the snapshot, so it reads the whole text; 'parity-recent' is another session and reads a pointer.
    expect(expected[0]).toContain('half done');
    expect(expected[0]).not.toContain('hippo session latest');
    expect(expected[1]).toContain('run `hippo session latest --id=parity`');
    expect(expected[1]).not.toContain('half done');
    for (const out of expected) {
      expect(out).toContain('rollback plan');
      expect(out).toContain('remote-named rows');
      expect(out).not.toContain('handshake');
    }

    const project = resolveProjectIdentity(cliProj);
    expect(project).toMatchObject({ name: 'acme-proj', legacyName: 'proj', aliases: ['github.com/acme/proj', 'proj'] });
    const ctx = ctxFor(srvStore);
    const staticHash = expect.stringMatching(BLOCK_HASH_RE);
    // The local hook points to another session's snapshot and drops its handoff, so the remote route needs both opt-ins to match it byte for byte.
    const pointers: PromptHookOptions = { continuity: 'pointer', ownHandoffOnly: true };
    expect(await buildPromptHookContext(ctx, { sessionId: 'parity', project, payload: withPrompt }, pointers)).toEqual({
      arm: null,
      stdout: expected[0],
      staticHash,
    });
    expect(
      await buildPromptHookContext(ctx, { sessionId: 'parity-recent', project, payload: noPrompt }, pointers),
    ).toEqual({ arm: null, stdout: expected[1], staticHash });
  });

  it("prints another session's snapshot whole unless the caller opts in to the pointer", async () => {
    const store = makeProject(path.join(tmp, 'p'));
    saveActiveTaskSnapshot(store, 'default', {
      task: 'ship',
      summary: 'half done',
      nextStep: 'run tests',
      sessionId: 'owner',
    });
    const ask = (opts?: PromptHookOptions) =>
      buildPromptHookContext(ctxFor(store), { sessionId: 'reader', project: PROJECT_P }, opts);
    const whole = await ask();
    expect(whole.stdout).toContain('half done');
    expect(whole.stdout).not.toContain('hippo session latest');
    const pointer = await ask({ continuity: 'pointer' });
    expect(pointer.stdout).toContain('run `hippo session latest --id=owner`');
    expect(pointer.stdout).not.toContain('half done');
  });

  it('prints the task state when no pin or memory is there to pick, as the local hook does', async () => {
    const dir = path.join(tmp, 'p');
    const store = makeProject(dir);
    saveActiveTaskSnapshot(store, 'default', {
      task: 'ship',
      summary: 'half done',
      nextStep: 'run tests',
      sessionId: 'state-only',
    });
    const payload: HookPayload = { session_id: 'state-only', hook_event_name: 'UserPromptSubmit' };
    const out = await buildPromptHookContext(ctxFor(store), { sessionId: 'state-only', project: PROJECT_P, payload });
    // The saving session reads it whole; the local hook, for another session, reads a pointer.
    expect(out.stdout).toContain('Active Task Snapshot');
    expect(out.stdout).toContain('half done');
    const local = localHook(dir, { ...payload, session_id: 'state-only-cli' });
    expect(local).toContain('Active Task Snapshot');
    expect(local).toContain('run `hippo session latest --id=state-only`');
    expect(local).not.toContain('half done');
  });

  it('rate 10000: books a holdout arm row and prints nothing, as the local holdout does', async () => {
    const store = makeProject(path.join(tmp, 'p'), 10000);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    expect(await buildPromptHookContext(ctxFor(store), { sessionId: 'h1', project: PROJECT_P })).toEqual({
      arm: 'holdout',
      ...NOTHING,
    });
    expect(ledger(store, `event = 'arm'`)).toEqual([
      { session_id: 'h1', tenant_id: 'default', surface: 'pilot', event: 'arm', items: 10000, block_hash: 'holdout' },
    ]);
    expect(ledger(store, `event = 'inject'`)).toEqual([]);
  });

  it('books the holdout arm row under the caller tenant, never the default one', async () => {
    const store = makeProject(path.join(tmp, 'p'), 10000);
    const ctx: FullContext = apiCtx(store, 't1', adminActor('prompt-hook-test'));
    expect(await buildPromptHookContext(ctx, { sessionId: 'h-t1', project: PROJECT_P })).toEqual({
      arm: 'holdout',
      ...NOTHING,
    });
    expect(ledger(store, `event = 'arm'`).map((r) => [r.session_id, r.tenant_id])).toEqual([['h-t1', 't1']]);
  });

  it('a treatment session gets the block and a `hippo` arm row', async () => {
    const store = makeProject(path.join(tmp, 'p'), 5000);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const id = sessionFor('hippo', 5000);
    const reply = await buildPromptHookContext(ctxFor(store), { sessionId: id, project: PROJECT_P });
    expect(reply.arm).toBe('hippo');
    expect(reply.stdout).toContain('rollback plan');
    expect(ledger(store, `event = 'arm'`).map((r) => [r.session_id, r.block_hash, r.items])).toEqual([
      [id, 'hippo', 5000],
    ]);
  });

  it('rate 0: arm is null and no arm row is booked', async () => {
    const store = makeProject(path.join(tmp, 'p'), 0);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const reply = await buildPromptHookContext(ctxFor(store), { sessionId: 'z0', project: PROJECT_P });
    expect(reply.arm).toBeNull();
    expect(reply.stdout).toContain('rollback plan');
    expect(ledger(store, `event = 'arm'`)).toEqual([]);
  });

  it('a sub-agent payload books no arm and follows its parent session', async () => {
    const store = makeProject(path.join(tmp, 'p'), 10000);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    await buildPromptHookContext(ctx, { sessionId: 'parent', project: PROJECT_P });
    const sub = await buildPromptHookContext(ctx, {
      sessionId: 'parent',
      project: PROJECT_P,
      payload: { session_id: 'parent', agent_id: 'a1' },
    });
    expect(sub).toEqual({ arm: 'holdout', ...NOTHING });
    const lonely = await buildPromptHookContext(ctx, {
      sessionId: 'lonely',
      project: PROJECT_P,
      payload: { session_id: 'lonely', agent_id: 'a2' },
    });
    expect(lonely).toEqual({ arm: 'holdout', ...NOTHING });
    expect(ledger(store, `event = 'arm'`).map((r) => r.session_id)).toEqual(['parent']);
  });

  it('skips the unchanged block on a repeat prompt once the caller says it printed it', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    const first = await buildPromptHookContext(ctx, { sessionId: 'again', project: PROJECT_P });
    expect(first.stdout).toContain('rollback plan');
    expect(first.staticHash).toMatch(BLOCK_HASH_RE);
    const printedHash = first.staticHash ?? undefined;
    expect(await buildPromptHookContext(ctx, { sessionId: 'again', project: PROJECT_P, printedHash })).toEqual({
      arm: null,
      ...NOTHING,
    });
    expect(ledger(store, `event = 'skip'`).map((r) => [r.session_id, r.surface])).toEqual([['again', 'hook']]);
  });

  it('sends the block again with no printed hash, though the ledger booked the same block last', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    const first = await buildPromptHookContext(ctx, { sessionId: 'lost', project: PROJECT_P });
    // A reply lost on the way, or a compaction the server never saw: the caller has no hash to send.
    const second = await buildPromptHookContext(ctx, { sessionId: 'lost', project: PROJECT_P });
    expect(second).toEqual(first);
    expect(ledger(store, `event = 'inject' AND surface = 'hook'`).map((r) => r.block_hash)).toEqual([
      first.staticHash,
      first.staticHash,
    ]);
    expect(ledger(store, `event = 'skip'`)).toEqual([]);
  });

  it('sends a changed block when the caller printed an older one, and books no skip row', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    const first = await buildPromptHookContext(ctx, { sessionId: 'old', project: PROJECT_P });
    pin(store, 'PINNED: the canary runs for an hour before the full rollout', 'p');
    const second = await buildPromptHookContext(ctx, {
      sessionId: 'old',
      project: PROJECT_P,
      printedHash: first.staticHash ?? undefined,
    });
    expect(second.stdout).toContain('canary runs');
    expect(second.staticHash).toMatch(BLOCK_HASH_RE);
    expect(second.staticHash).not.toBe(first.staticHash);
    expect(ledger(store, `event = 'skip'`)).toEqual([]);
  });

  it('books no skip row for a well-formed hash the caller never got', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    const first = await buildPromptHookContext(ctx, { sessionId: 'wrong', project: PROJECT_P });
    const printedHash = first.staticHash === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef';
    expect(await buildPromptHookContext(ctx, { sessionId: 'wrong', project: PROJECT_P, printedHash })).toEqual(first);
    expect(ledger(store, `event = 'skip'`)).toEqual([]);
  });

  it('still resends an acknowledged block after refreshTurns skips', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ pinnedInject: { refreshTurns: 2 } }));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const ctx = ctxFor(store);
    const first = await buildPromptHookContext(ctx, { sessionId: 'refresh', project: PROJECT_P });
    const printedHash = first.staticHash ?? undefined;
    const sent: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      sent.push(
        (await buildPromptHookContext(ctx, { sessionId: 'refresh', project: PROJECT_P, printedHash })).stdout !== '',
      );
    }
    expect(sent).toEqual([false, false, true, false]);
  });

  it.each([
    ['upper case', '0123456789ABCDEF'],
    ['15 characters', '0123456789abcde'],
    ['17 characters', '0123456789abcdef0'],
    ['a non-hex letter', '0123456789abcdeg'],
  ])('rejects a printed hash in %s as a bad request', async (_name, printedHash) => {
    const store = makeProject(path.join(tmp, 'p'));
    await expect(
      buildPromptHookContext(ctxFor(store), { sessionId: 's', project: PROJECT_P, printedHash }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it('gives a sub-agent the block but no hash to record', async () => {
    const store = makeProject(path.join(tmp, 'p'), 0);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const sub = await buildPromptHookContext(ctxFor(store), {
      sessionId: 'parent',
      project: PROJECT_P,
      payload: { session_id: 'parent', agent_id: 'a1' },
    });
    expect(sub.stdout).toContain('rollback plan');
    expect(sub.staticHash).toBeNull();
  });

  it('books a caller arm row even when another tenant already holds that session id', async () => {
    const store = makeProject(path.join(tmp, 'p'), 10000);
    for (const tenantId of ['t-a', 't-b']) {
      const ctx: FullContext = apiCtx(store, tenantId, adminActor('prompt-hook-test'));
      expect((await buildPromptHookContext(ctx, { sessionId: 'same-id', project: PROJECT_P })).arm).toBe('holdout');
    }
    expect(ledger(store, `event = 'arm'`).map((r) => r.tenant_id)).toEqual(['t-a', 't-b']);
  });

  it.each([
    ['a long session id', { sessionId: 'x'.repeat(MAX_ID_LEN + 1), project: PROJECT_P }],
    ['a long project name', { sessionId: 's', project: { ...PROJECT_P, name: 'n'.repeat(MAX_ID_LEN + 1) } }],
    ['a long alias', { sessionId: 's', project: { ...PROJECT_P, aliases: ['a'.repeat(MAX_ID_LEN + 1)] } }],
    [
      'eleven aliases',
      { sessionId: 's', project: { ...PROJECT_P, aliases: Array.from({ length: 11 }, (_, i) => `a${i}`) } },
    ],
  ])('rejects %s as a bad request', async (_name, req) => {
    const store = makeProject(path.join(tmp, 'p'));
    await expect(buildPromptHookContext(ctxFor(store), req)).rejects.toBeInstanceOf(BadRequestError);
  });

  it('takes ten aliases at the length cap', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const aliases = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(MAX_ID_LEN, 'a'));
    expect(
      (await buildPromptHookContext(ctxFor(store), { sessionId: 's', project: { ...PROJECT_P, aliases } })).stdout,
    ).toContain('rollback plan');
  });
});

describe('promptHookContext on a shared store', () => {
  const SHARED = { sharedStore: true } as const;
  const ask = (store: string, sessionId: string, shared: boolean): Promise<{ arm: string | null; stdout: string }> =>
    buildPromptHookContext(ctxFor(store), { sessionId, project: PROJECT_P }, shared ? SHARED : undefined);

  it('keeps only the caller project rows in the recent tail; pins are unchanged', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: the user-global pin about the rollback plan', '');
    writeEntry(store, {
      ...createMemory('Kafka consumers in the billing service must be paused with kafka-pause.sh first'),
      originProject: 'p',
    });
    writeEntry(store, {
      ...createMemory('Somebody keeps personal shell aliases in the dotfiles repo on the build box'),
      originProject: '',
    });
    const own = await ask(store, 'tail-own', false);
    expect(own.stdout).toContain('dotfiles');
    const shared = await ask(store, 'tail-shared', true);
    expect(shared.stdout).toContain('kafka-pause.sh');
    expect(shared.stdout).toContain('user-global pin');
    expect(shared.stdout).not.toContain('dotfiles');
  });

  it('leaves out the global store of the user running the server', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const globalStore = path.join(tmp, 'global');
    initTestStore(globalStore);
    pin(globalStore, 'PINNED: the operator keeps a personal note about the vpn', '');
    expect((await ask(store, 'g-own', false)).stdout).toContain('personal note');
    const shared = await ask(store, 'g-shared', true);
    expect(shared.stdout).toContain('rollback plan');
    expect(shared.stdout).not.toContain('personal note');
  });

  it('shows task state only to the owner that saved it, in any of its sessions', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    pin(store, 'PINNED: always check the rollback plan', 'p');
    saveActiveTaskSnapshot(
      store,
      'default',
      { task: 'ship', summary: 'half done', nextStep: 'run tests', sessionId: 'owner' },
      { owner: 'prompt-hook-test', project: ['p'] },
    );
    expect((await ask(store, 'someone-else', false)).stdout).toContain('Active Task Snapshot');
    const otherCtx: FullContext = { ...ctxFor(store), actor: { subject: 'api_key:hk_other', role: 'member' } };
    const other = await buildPromptHookContext(
      otherCtx,
      { sessionId: 'someone-else-shared', project: PROJECT_P },
      SHARED,
    );
    expect(other.stdout).toContain('rollback plan');
    expect(other.stdout).not.toContain('Active Task Snapshot');
    expect((await ask(store, 'owner-next-session', true)).stdout).toContain('Active Task Snapshot');
  });

  it('records nothing and books no arm when the served root has no store, never falling back to the global one', async () => {
    const globalStore = makeProject(path.join(tmp, 'home'), 10000);
    vi.stubEnv('HIPPO_HOME', globalStore);
    const served = path.join(tmp, 'srv', '.hippo');
    expect(await ask(served, 'no-store', true)).toEqual({ arm: null, ...NOTHING });
    expect(ledger(globalStore, '1 = 1')).toEqual([]);
    expect(fs.existsSync(path.join(served, 'hippo.db'))).toBe(false);
    expect((await ask(served, 'no-store', false)).arm).toBe('holdout');
    expect(ledger(globalStore, `event = 'arm'`).map((r) => r.session_id)).toEqual(['no-store']);
  });
});

interface DeliveryRow {
  session_id: string | null;
  event_type: string;
  runtime: string;
  session_state: string;
  block_state: string;
  write_store: string;
  emitted_hash: string | null;
}

function deliveryRows(store: string): DeliveryRow[] {
  const db = openHippoDb(store);
  try {
    // SAFETY: the SELECT names exactly the columns of DeliveryRow.
    return db
      .prepare(
        `SELECT session_id, event_type, runtime, session_state, block_state, write_store, emitted_hash
         FROM delivery_events ORDER BY id`,
      )
      .all() as DeliveryRow[];
  } finally {
    closeHippoDb(db);
  }
}

interface StoreFlags {
  readonly sharedStore?: boolean;
  readonly pilot?: { readonly holdoutRateBp: number };
}

function ledgerOn(store: string, extra: StoreFlags = {}): void {
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ ...extra, deliveryLedger: { enabled: true } }));
}

const asked = (sessionId: string): HookPayload => ({
  session_id: sessionId,
  prompt: 'what do we check before a deploy',
  hook_event_name: 'UserPromptSubmit',
});

const shownText = (stdout: string): string => {
  // SAFETY: a rendered UserPromptSubmit reply is the hookSpecificOutput envelope hookReply builds.
  const reply = JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } };
  return reply.hookSpecificOutput.additionalContext;
};

const promptRows = (store: string) =>
  deliveryRows(store)
    .filter((r) => r.event_type === 'prompt-submit')
    .map(({ event_type, runtime, session_state, block_state }) => ({
      event_type,
      runtime,
      session_state,
      block_state,
    }));

async function forwardedAndLocal(extra: StoreFlags, sessionId: string) {
  const cliProj = path.join(tmp, 'cli', 'proj');
  const cliStore = makeProject(cliProj);
  ledgerOn(cliStore, extra);
  const srvStore = makeProject(path.join(tmp, 'srv', 'proj'));
  ledgerOn(srvStore, extra);
  localHook(cliProj, asked(sessionId));
  await buildPromptHookContext(ctxFor(srvStore), { sessionId, project: PROJECT_P, payload: asked(sessionId) });
  return { forwarded: promptRows(srvStore), local: promptRows(cliStore) };
}

const COMBINED_SCRIPT = `
  const { promptHookContext, sessionEndHandoffForCaller } = await import('hippo-memory/server');
  const { sqliteStore, loadConfig } = await import('hippo-memory/store-kit');
  const { seenBlockHashes } = await import('hippo-memory/session-text');
  const root = process.argv[1];
  const ctx = {
    tenantId: 'default',
    actor: { subject: 'api_key:hk_member', role: 'member', owner: 'member' },
    store: sqliteStore(root),
    config: loadConfig(root),
  };
  const project = { name: 'p', legacyName: 'p' };
  const payload = JSON.parse(process.argv[2]) ?? undefined;
  const reply = await promptHookContext(ctx, { sessionId: 'c1', project, payload }, { sharedStore: true });
  const shown = JSON.parse(reply.stdout).hookSpecificOutput.additionalContext;
  const attachment = { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [shown] };
  const transcript = [
    { type: 'user', message: { role: 'user', content: payload?.prompt ?? 'a prompt' } },
    { type: 'attachment', attachment },
  ].map((line) => JSON.stringify(line)).join(String.fromCharCode(10));
  const seen = seenBlockHashes(transcript).map((block) => block.blockHash);
  const end = { sessionId: 'c1', project, workingState: null, evidence: null, seen };
  const ended = await sessionEndHandoffForCaller(ctx, end);
  console.log(JSON.stringify({ seen, confirmed: ended.confirmed }));
`;

describe("promptHookContext books the forwarded prompt's delivery row", () => {
  it('books one prompt-submit row with the hash of the block it returned', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    ledgerOn(store);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    const reply = await buildPromptHookContext(ctxFor(store), {
      sessionId: 'd1',
      project: PROJECT_P,
      payload: asked('d1'),
    });
    expect(deliveryRows(store)).toEqual([
      {
        session_id: 'd1',
        event_type: 'prompt-submit',
        runtime: 'claude-code',
        session_state: 'payload',
        block_state: 'sent',
        write_store: 'local',
        emitted_hash: blockHash(shownText(reply.stdout)),
      },
    ]);
  });

  it.each([
    ['a holdout session', { pilot: { holdoutRateBp: 10000 } }, 'disabled'],
    ['a store with nothing pinned or stored', {}, 'empty'],
  ])('books one row for %s, as the local hook does', async (_name, extra, block_state) => {
    const { forwarded, local } = await forwardedAndLocal(extra, 'nil');
    expect(forwarded).toEqual([
      { event_type: 'prompt-submit', runtime: 'claude-code', session_state: 'payload', block_state },
    ]);
    expect(local).toEqual(forwarded);
  });

  it('books no row for a sub-agent prompt, and none with the ledger off', async () => {
    const on = makeProject(path.join(tmp, 'on'));
    ledgerOn(on);
    pin(on, 'PINNED: always check the rollback plan', 'p');
    const sub = { ...asked('d2'), agent_id: 'a1' };
    const subReply = await buildPromptHookContext(ctxFor(on), { sessionId: 'd2', project: PROJECT_P, payload: sub });
    expect(subReply.stdout).toContain('rollback plan');
    expect(deliveryRows(on)).toEqual([]);
    const off = makeProject(path.join(tmp, 'off'));
    pin(off, 'PINNED: always check the rollback plan', 'p');
    await buildPromptHookContext(ctxFor(off), { sessionId: 'd3', project: PROJECT_P, payload: asked('d3') });
    expect(deliveryRows(off)).toEqual([]);
  });

  it('on a shared store books no row outside that store, never in the global one', async () => {
    const globalStore = makeProject(path.join(tmp, 'home'));
    ledgerOn(globalStore);
    vi.stubEnv('HIPPO_HOME', globalStore);
    const served = path.join(tmp, 'srv', '.hippo');
    const ask = (sessionId: string, opts?: PromptHookOptions) =>
      buildPromptHookContext(ctxFor(served), { sessionId, project: PROJECT_P, payload: asked(sessionId) }, opts);
    await ask('sh', { sharedStore: true });
    expect(deliveryRows(globalStore)).toEqual([]);
    await ask('own');
    expect(deliveryRows(globalStore).map((r) => [r.session_id, r.write_store])).toEqual([['own', 'global']]);
  });

  it('a ledger that refuses the delivery write leaves the reply as it was and never fails the request', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    ledgerOn(store, { pilot: { holdoutRateBp: 10000 } });
    const ctx = ctxFor(store);
    const { reach } = ctx;
    if (reach?.ledger === undefined) throw new Error('apiCtx gives a reach with the store as its ledger home');
    const refusing = { ...reach.ledger.ledger, recordTurn: () => Promise.reject(new Error('refused')) };
    const faulty: FullContext = { ...ctx, reach: { ...reach, ledger: { ...reach.ledger, ledger: refusing } } };
    const req = { sessionId: 'hold', project: PROJECT_P, payload: asked('hold') };
    await expect(buildPromptHookContext(faulty, req)).resolves.toEqual({ arm: 'holdout', ...NOTHING });
  });

  it('a ledger that refuses every turn holding a delivery row leaves the reply as it was, on a first render and on a reused block', async () => {
    const off = makeProject(path.join(tmp, 'off'));
    pin(off, 'PINNED: always check the rollback plan', 'p');
    const ok = path.join(tmp, 'ok', '.hippo');
    const bad = path.join(tmp, 'bad', '.hippo');
    for (const store of [ok, bad]) {
      copyTree(off, store);
      ledgerOn(store);
    }
    const refusing = refusingDelivery(ctxFor(bad));
    const ask = (ctx: FullContext, sessionId: string, printedHash?: string) =>
      buildPromptHookContext(ctx, { sessionId, project: PROJECT_P, payload: asked(sessionId), printedHash });
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const base = await ask(ctxFor(off), 'rt1');
      expect(base.stdout).toContain('rollback plan');
      await expect(ask(refusing, 'rt1')).resolves.toEqual(base);
      const printedHash = (await ask(ctxFor(bad), 'rt2')).staticHash ?? undefined;
      await ask(ctxFor(ok), 'rt2');
      const reused = await ask(ctxFor(ok), 'rt2', printedHash);
      expect(reused).toEqual({ arm: null, ...NOTHING });
      await expect(ask(refusing, 'rt2', printedHash)).resolves.toEqual(reused);
    } finally {
      stderr.mockRestore();
    }
    expect(written.filter((l) => l.includes('delivery ledger write failed: refused'))).toHaveLength(2);
    expect(deliveryRows(bad).map((r) => r.session_id)).toEqual(['rt2']);
  });

  it('prints the same bytes, hash and arm with the ledger on, off, or failing its write', async () => {
    const off = makeProject(path.join(tmp, 'off'));
    pin(off, 'PINNED: always check the rollback plan', 'p');
    writeEntry(off, { ...createMemory('Deploys pause the billing consumers with kafka-pause.sh'), originProject: 'p' });
    const on = path.join(tmp, 'on', '.hippo');
    const failing = path.join(tmp, 'failing', '.hippo');
    copyTree(off, on);
    copyTree(off, failing);
    ledgerOn(on);
    ledgerOn(failing);
    const db = openHippoDb(failing);
    try {
      db.exec(`CREATE TRIGGER no_delivery BEFORE INSERT ON delivery_events BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    } finally {
      closeHippoDb(db);
    }
    const req = { sessionId: 'eq', project: PROJECT_P, payload: asked('eq') };
    const replies = [];
    for (const store of [off, on, failing]) replies.push(await buildPromptHookContext(ctxFor(store), req));
    expect(replies[0]?.stdout).toContain('rollback plan');
    expect(replies[1]).toEqual(replies[0]);
    expect(replies[2]).toEqual(replies[0]);
    expect([off, on, failing].map((store) => deliveryRows(store).length)).toEqual([0, 1, 0]);
  });

  it('a request with no payload, or a payload without hook_event_name, still books a prompt-submit row', async () => {
    const store = makeProject(path.join(tmp, 'p'));
    ledgerOn(store);
    pin(store, 'PINNED: always check the rollback plan', 'p');
    await buildPromptHookContext(ctxFor(store), { sessionId: 'n1', project: PROJECT_P });
    const bare = { session_id: 'n2', prompt: 'what do we check before a deploy' };
    await buildPromptHookContext(ctxFor(store), { sessionId: 'n2', project: PROJECT_P, payload: bare });
    expect(deliveryRows(store).map((r) => [r.session_id, r.event_type, r.block_state])).toEqual([
      ['n1', 'prompt-submit', 'sent'],
      ['n2', 'prompt-submit', 'sent'],
    ]);
  });

  it.each([
    ['with its payload', JSON.stringify(asked('c1'))],
    ['with no payload', 'null'],
  ])(
    'a forwarded session end confirms the row the forwarded prompt booked %s, through the built server entry',
    (_name, sent) => {
      const store = makeProject(path.join(tmp, 'served'));
      ledgerOn(store, { sharedStore: true });
      pin(store, 'PINNED: always check the rollback plan', 'p');
      const out = runModuleScript<{ seen: string[]; confirmed: number }>(COMBINED_SCRIPT, store, sent);
      const rows = deliveryRows(store).filter((r) => r.event_type === 'prompt-submit');
      expect(rows.map((r) => [r.session_id, r.block_state])).toEqual([['c1', 'sent']]);
      expect(out).toEqual({ seen: [rows[0]?.emitted_hash], confirmed: 1 });
    },
  );
});

describe('subpath exports resolve', () => {
  it.each([
    ['hippo-memory/project-identity', 'resolveProjectIdentity', 'function'],
    ['hippo-memory/project-identity', 'MAX_PROJECT_ALIASES', 'number'],
    ['hippo-memory/project-identity', 'MCP_PROJECT_SCOPED_HEADER', 'string'],
    ['hippo-memory/project-identity', 'originInSql', 'undefined'],
    ['hippo-memory/project-identity', '_resetProjectIdentityCacheForTests', 'undefined'],
    ['hippo-memory/json-hooks', 'installJsonHooks', 'function'],
    ['hippo-memory/json-hooks', 'uninstallJsonHooks', 'function'],
    ['hippo-memory/json-hooks', 'resolveJsonHookPaths', 'function'],
    ['hippo-memory/json-hooks', 'readJsonFile', 'function'],
    ['hippo-memory/json-hooks', 'writeSettingsFile', 'function'],
    ['hippo-memory/json-hooks', 'checkUninstallable', 'undefined'],
    ['hippo-memory/server', 'promptHookContext', 'function'],
    ['hippo-memory/server', 'HttpError', 'function'],
    ['hippo-memory/server', 'captureSessionTexts', 'function'],
    ['hippo-memory/session-text', 'collectSessionTurns', 'function'],
    ['hippo-memory/session-text', 'sessionTail', 'function'],
    ['hippo-memory/session-text', 'scrubForSharing', 'function'],
    ['hippo-memory/session-text', 'transcriptWorkingState', 'function'],
    ['hippo-memory/session-text', 'WORKING_STATE_CAPS', 'object'],
    ['hippo-memory/session-text', 'lessonFromFailure', 'function'],
    ['hippo-memory/session-text', 'failureReport', 'function'],
    ['hippo-memory/session-text', 'collectHandoffEvidence', 'function'],
    ['hippo-memory/session-text', 'createdPullRefs', 'function'],
    ['hippo-memory/session-text', 'seenBlockHashes', 'function'],
    ['hippo-memory/session-text', 'githubArtifactRef', 'function'],
    ['hippo-memory/session-text', 'compactSummaryBody', 'function'],
    ['hippo-memory/session-text', 'parseCompactionItems', 'function'],
    ['hippo-memory/session-text', 'COMPACTION_ITEM_MAX_CHARS', 'number'],
    ['hippo-memory/session-text', 'COMPACTION_ITEM_ROW_CAP', 'number'],
    ['hippo-memory/session-text', 'summariseTranscript', 'undefined'],
  ])('%s: typeof %s is %s in the build', (specifier, name, type) => {
    const script = `const m = await import('${specifier}'); console.log(typeof m.${name});`;
    // cwd is the checkout because self-reference resolves from the nearest package.json.
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO,
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe(type);
  });
});
