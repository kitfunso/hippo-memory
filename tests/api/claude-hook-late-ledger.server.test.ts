import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import type { Context } from '../../src/api/types.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { RequestDeadline } from '../../src/base/util/request-scope.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { loadConfig } from '../../src/host/config-file.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { storeForRequest } from '../../src/store/sqlite/runtime/worker-store.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { apiCtx, testReach } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { testInfra } from '../_helpers/infra.js';
import { makeStore } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import {
  cleanups,
  holdWholeFile,
  holdWriteLock,
  newRoot,
  onDb,
  patientStore,
  start,
  undoAll,
} from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const PIN = 'the pin the first turn of the session sent';
const PAST_LEDGER_BUDGET_MS = 400;

function turnOf(root: string, sessionTurns: SerialQueues<string>): ClaudeHookTurn {
  const cwd = dirname(root);
  return {
    stdinText: JSON.stringify({ session_id: 's-late', prompt: 'what next', cwd, hook_event_name: 'UserPromptSubmit' }),
    project: resolveProjectIdentity(cwd),
    scope: null,
    recall: { on: false, budgetMs: 4000, pause: recallPause(), within: () => apiCtx(root) },
    dedupe: true,
    sessionTurns,
  };
}

function onWorkersWithBudgetedLedger(root: string): Context {
  const { store } = patientStore(root);
  cleanups.push(() => store.close());
  const ctx = apiCtx(root);
  const { reach } = ctx;
  if (reach?.ledger === undefined) throw new Error('the store has no ledger');
  const ledger = budgetedLedger({ books: store.ledger, reads: store.ledger }, new StoreRuntime(), false);
  return { ...ctx, store, reach: { ...reach, ledger: { ...reach.ledger, ledger } } };
}

function hookEvents(root: string): string[] {
  return onDb(root, (db) => {
    // SAFETY: the SELECT reads one text column, event.
    const rows = db.prepare("SELECT event FROM token_ledger WHERE surface = 'hook' ORDER BY id").all() as {
      event: string;
    }[];
    return rows.map((row) => row.event);
  });
}

describe('a hook turn whose early ledger lookup ran out of time', () => {
  it('looks again when it decides, so unchanged pins are not sent and booked twice', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-late-ledger-home'));
    const root = newRoot('hook-late-ledger');
    writeEntry(root, { ...createMemory(PIN), pinned: true });
    const sessionTurns = new SerialQueues<string>();
    const first = apiCtx(root);
    expect(await claudeHookTurn(first, turnOf(root, sessionTurns))).toContain(PIN);
    await first.store.close();

    const ctx = onWorkersWithBudgetedLedger(root);
    const held = holdWholeFile(root);
    const second = claudeHookTurn(ctx, turnOf(root, sessionTurns));
    setTimeout(held.release, PAST_LEDGER_BUDGET_MS);

    expect(await second).not.toContain(PIN);
    expect(hookEvents(root)).toEqual(['inject', 'skip']);
  });
});

const RECALL_HEADING = '## Prompt-Relevant Memory';
const RECALL_PIN = 'the pin a worker deadline keeps';
const RECALLED = 'the deploy needs a signed release tag first';
const LATE_RECALL = 'prompt recall missed its deadline';
const RECALL_FAILED = 'prompt recall failed';
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };

function captureStderr(): string[] {
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  onTestFinished(() => stderr.mockRestore());
  return lines;
}

function promptStdin(root: string, sessionId: string): string {
  return JSON.stringify({
    session_id: sessionId,
    prompt: 'what does the deploy need first',
    cwd: dirname(root),
    hook_event_name: 'UserPromptSubmit',
  });
}

function workerCtx(root: string, store: Context['store']): Context {
  return {
    tenantId: 'default',
    actor: adminActor('test'),
    store,
    reach: testReach(root, store),
    config: loadConfig(root),
    infra: testInfra(),
  };
}

async function workerAfterSetup(root: string) {
  const built = patientStore(root);
  cleanups.push(() => built.store.close());
  await built.executor.setUp();
  built.executor.terminateWriter();
  while (built.executor.liveThreads() > 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return built;
}

function releaseOnce(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

describe('claudeHookTurn recall and shared task-state read on workers', () => {
  it('delivers the pins block and pauses recall when recall budget expires during a held read', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b1-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const root = newRoot('hook-worker-b1');
    writeFileSync(join(root, 'config.json'), JSON.stringify(RECALL_ON));
    writeEntry(root, { ...createMemory(RECALL_PIN), pinned: true });
    writeEntry(root, createMemory(RECALLED));
    const { sent, store } = await workerAfterSetup(root);
    const ctx = workerCtx(root, store);
    const pause = recallPause();
    const stderr = captureStderr();
    const held = holdWholeFile(root);
    const release = releaseOnce(held.release);
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-b1'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: 60,
        pause,
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    const pending = claudeHookTurn(ctx, turn);
    const settled = Promise.allSettled([pending]);
    try {
      await sent('base.continuity', 1);
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      release();
    }
    await settled;
    const text = await pending;
    expect(text).toContain(RECALL_PIN);
    expect(text).not.toContain(RECALL_HEADING);
    expect(pause.paused(Date.now())).toBe(true);
    expect(stderr.filter((line) => line.includes(LATE_RECALL))).toHaveLength(1);
  });

  it('does not pause recall when a shorter request deadline expires during the shared worker read', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b2-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const root = newRoot('hook-worker-b2');
    writeFileSync(join(root, 'config.json'), JSON.stringify(RECALL_ON));
    writeEntry(root, { ...createMemory(RECALL_PIN), pinned: true });
    writeEntry(root, createMemory(RECALLED));
    const { store } = await workerAfterSetup(root);
    const reqStore = storeForRequest(store, { deadline: new RequestDeadline(Date.now() + 80) });
    const ctx = workerCtx(root, reqStore);
    const pause = recallPause();
    const stderr = captureStderr();
    const held = holdWholeFile(root);
    const release = releaseOnce(held.release);
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-b2'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: 4000,
        pause,
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    try {
      await expect(claudeHookTurn(ctx, turn)).rejects.toThrow(DeadlineExceededError);
    } finally {
      release();
    }
    expect(pause.paused(Date.now())).toBe(false);
    expect(stderr.filter((line) => line.includes(RECALL_FAILED))).toHaveLength(1);
    expect(stderr.filter((line) => line.includes(LATE_RECALL))).toEqual([]);

    const unblocked = workerCtx(root, store);
    const after = await claudeHookTurn(unblocked, {
      ...turn,
      stdinText: promptStdin(root, 's-b2-next'),
      recall: {
        ...turn.recall,
        within: (limits) => ({ ...unblocked, store: storeForRequest(store, limits) }),
      },
    });
    expect(after).toContain(RECALL_PIN);
    expect(after).toContain(RECALL_HEADING);
  });

  it('answers 504 deadline_exceeded on POST /v1/context/prompt when a shorter request deadline expires', async () => {
    const home = newRoot('hook-route-b2-home');
    vi.stubEnv('HIPPO_HOME', home);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '4000');
    const proj = makeStore('hook-route-b2-proj', { config: RECALL_ON });
    writeEntry(proj.root, { ...createMemory(RECALL_PIN), pinned: true });
    writeEntry(proj.root, createMemory(RECALLED));
    registerWorkspace(home, proj.base);
    const homeCtx = apiCtx(home, 'default', adminActor('test'));
    let hookKey: string;
    try {
      hookKey = (await authCreateHookKey(homeCtx, { label: 'prompt-hook' })).plaintext;
    } finally {
      await homeCtx.store.close();
    }
    const server = await start(home);
    await fetch(`${server.url}/ready`);
    const lock = holdWriteLock(proj.root);
    const release = releaseOnce(lock.release);
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '80');
    const body = JSON.stringify({
      session_id: 's-route-b2',
      prompt: 'what does the deploy need first',
      cwd: proj.base,
      hook_event_name: 'UserPromptSubmit',
    });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${hookKey}` };
    try {
      const res = await fetch(`${server.url}/v1/context/prompt`, { method: 'POST', headers, body });
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({
        error: expect.any(String),
        code: 'deadline_exceeded',
        requestId: res.headers.get('x-request-id'),
      });
    } finally {
      vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
      release();
    }
    const ok = await fetch(`${server.url}/v1/context/prompt`, { method: 'POST', headers, body });
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining(RECALL_PIN),
      },
    });
    expect(text).toContain(RECALL_HEADING);
  });
});
