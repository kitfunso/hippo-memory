// The constants, worlds and turns the context-prompt-route test files share.
import { expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { adminActor, authCreate } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import type { HippoStore } from '../../src/entry/store-kit.js';
import type { ServerHandle } from '../../src/server.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { apiCtx } from './api-ctx.js';
import { createMemory } from './default-half-life-memory.js';
import { writeEntry } from './root-forms.js';
import { cleanups, onDb, start } from './store-worker-server.js';
import { holdClock } from './store-call-holds.js';
import { makeRoot, makeStore } from './make-root.js';
import { waitFor } from './wait-for.js';

export const HOOK_PATH = '/v1/context/prompt';
export const RECALL_HEADING = '## Prompt-Relevant Memory';
export const GLOBAL_PIN = 'every reply names the file it changed';
export const PROMPT = 'what does the deploy need first';
export const RECALLED = 'the deploy needs a signed release tag first';
export const HOOK_KEY_ONLY = 'this key opens only POST /v1/context/prompt';
export const HOOK_ROUTE_ONLY = 'POST /v1/context/prompt takes only a prompt hook key';
export const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };
export const WARM_TRIES = 6;
export const WARM_GAP_MS = 300;
export const HELD_RECALL_MS = 43_210;
export const RECALL_READ = 'contextReads.ambientCandidates';

export interface HookPayload {
  readonly session_id: string;
  readonly prompt: string;
  readonly hook_event_name: string;
  readonly cwd?: string;
}

export interface ProjectConfig {
  readonly pinnedInject?: {
    readonly promptRecall: boolean;
    readonly promptRecallThreshold?: number;
    readonly promptRecallMinShared?: number;
  };
  readonly contextProjectIsolation?: boolean;
  readonly pilot?: { readonly holdoutRateBp: number };
  readonly deliveryLedger?: { readonly enabled: boolean };
}

export interface World {
  readonly base: string;
  readonly home: string;
  readonly server: ServerHandle;
  readonly hookKey: string;
}

export function remember(root: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  writeEntry(root, { ...createMemory(content), ...fields });
}

export function pin(root: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  remember(root, content, { pinned: true, ...fields });
}

export function within(w: World, label: string): string {
  return mkdtempSync(join(w.base, `${label}-`));
}

export async function mintKey(home: string, hook: boolean, tenant = 'default'): Promise<string> {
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

export async function world(storeAt?: (home: string) => HippoStore): Promise<World> {
  const base = makeRoot('prompt-hook', { init: false });
  const home = makeRoot('prompt-hook-home');
  vi.stubEnv('HIPPO_HOME', home);
  pin(home, GLOBAL_PIN);
  const hookKey = await mintKey(home, true);
  return { base, home, hookKey, server: await start(home, storeAt?.(home)) };
}

export function project(w: World, label: string, config?: ProjectConfig, listed = true): string {
  const { base } = makeStore(label, config ? { config } : {});
  if (listed) registerWorkspace(w.home, base);
  return base;
}

export function foldsNoCase(dir: string): boolean {
  if (process.platform === 'win32') {
    spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' });
  }
  mkdirSync(join(dir, 'Repo'));
  return !existsSync(join(dir, 'repo'));
}

export function payload(cwd: string, session = 's-1', prompt = PROMPT): HookPayload {
  return { session_id: session, cwd, prompt, hook_event_name: 'UserPromptSubmit' };
}

export function turn(
  w: World,
  body: HookPayload,
  headers: Record<string, string> = {},
  key = w.hookKey,
): Promise<Response> {
  return fetch(`${w.server.url}${HOOK_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

export async function contextOf(res: Response): Promise<string> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  // SAFETY: a 200 from the prompt hook route is the hook envelope, asserted field by field below.
  const body = JSON.parse(text) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(body.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
  return body.hookSpecificOutput.additionalContext;
}

export async function refusal(res: Response): Promise<{ status: number; text: string }> {
  return { status: res.status, text: await res.text() };
}

export function ledgerRows(root: string, session: string): unknown[] {
  return onDb(root, (db) =>
    db.prepare('SELECT surface, event, block_hash FROM token_ledger WHERE session_id = ? ORDER BY id').all(session),
  );
}

export function heldOpen(file: string): DatabaseSyncLike {
  const holder = new DatabaseSync(file);
  holder.prepare('SELECT count(*) FROM sqlite_master').get();
  return holder;
}

export function leftAlone(end: '-wal' | '-shm'): (root: string, content: string) => void {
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

export function walAndShm(root: string, content: string): void {
  const holder = heldOpen(join(root, 'hippo.db'));
  cleanups.push(() => {
    if (holder.isOpen !== false) holder.close();
  });
  pin(root, content);
}

export async function statusOf(res: Response): Promise<number> {
  await res.arrayBuffer();
  return res.status;
}

export async function bookHoldout(w: World, cwd: string, session: string): Promise<void> {
  const root = join(cwd, '.hippo');
  await waitFor(
    async () => {
      expect(await statusOf(await turn(w, payload(cwd, session)))).toBe(204);
      return JSON.stringify(ledgerRows(root, session)).includes('"block_hash":"holdout"');
    },
    { what: `the holdout arm of ${session} in the ledger`, intervalMs: WARM_GAP_MS },
  );
}

export function postWithoutKey(w: World, body: string): Promise<number> {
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

export async function warmThenHoldClock(w: World, cwd: string): Promise<void> {
  const statuses: number[] = [];
  for (let tries = 0; tries < WARM_TRIES && statuses.at(-1) !== 204; tries++) {
    statuses.push(await statusOf(await turn(w, payload(cwd, 'warm-up'))));
    await new Promise((settle) => setTimeout(settle, WARM_GAP_MS));
  }
  expect(statuses.at(-1), `warm-up statuses ${statuses.join(', ')}`).toBe(204);
  holdClock();
}
