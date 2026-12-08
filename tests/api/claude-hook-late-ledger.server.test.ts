import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { dirname } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import type { Context } from '../../src/api/types.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { SERVER_DB_WAIT_MS } from '../../src/db/index.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { ledgerForRequest } from '../../src/store/sqlite/runtime/worker-store.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hookHealth, promptHookServer } from '../_helpers/prompt-hook-server.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { heldPosts, jobPosted, jobStarted } from '../_helpers/store-call-holds.js';
import { stalledLedgerRead } from '../_helpers/hook-route-orders.js';
import { waitFor } from '../_helpers/wait-for.js';
import {
  cleanups,
  holdWholeFile,
  holdWholeFileWhenFree,
  newRoot,
  onDb,
  patientStore,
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

function onWorkersWithBudgetedLedger(root: string) {
  const { store } = patientStore(root);
  cleanups.push(() => store.close());
  const ctx = apiCtx(root);
  const { reach } = ctx;
  if (reach?.ledger === undefined) throw new Error('the store has no ledger');
  const reads = (budget: AbortSignal) => ledgerForRequest(store, { signal: budget });
  const runtime = new StoreRuntime();
  const ledger = budgetedLedger({ books: store.ledger, reads }, runtime, false);
  const onWorkers: Context = { ...ctx, store, reach: { ...reach, ledger: { ...reach.ledger, ledger } } };
  return { ctx: onWorkers, runtime };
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

    const { ctx, runtime } = onWorkersWithBudgetedLedger(root);
    const held = holdWholeFile(root);
    const second = claudeHookTurn(ctx, turnOf(root, sessionTurns));
    setTimeout(held.release, PAST_LEDGER_BUDGET_MS);

    expect(await second).not.toContain(PIN);
    // A booking past its ledger budget lands after the turn answers; a server settles it before it closes.
    await runtime.settle();
    expect(hookEvents(root)).toEqual(['inject', 'skip']);
  });
});

const RECALL_HEADING = '## Prompt-Relevant Memory';
const RECALL_PIN = 'the pin a worker deadline keeps';
const RECALLED = 'the deploy needs a signed release tag first';
const RECALL_FAILED = 'prompt recall failed';
const RECALL_BUDGET_MS = 20_000;
const SERVER_HELD_READ_DEADLINE_MS = SERVER_DB_WAIT_MS - 50;
const WORKER_STOPPED_LEDGER_READ = "read worker stopped 'ledger.lastSent' because its caller aborted it";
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

function releaseOnce(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

async function promptRoute(label: string) {
  vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(RECALL_BUDGET_MS));
  const route = await promptHookServer(label, { config: RECALL_ON, pin: RECALL_PIN, recalled: RECALLED });
  const { server, headers, postPrompt } = route;
  await fetch(`${server.url}/ready`);
  const realSetTimeout = globalThis.setTimeout;
  const idleTimerSpy = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay) => realSetTimeout(callback, delay === 30 * 60_000 ? 10 : delay));
  let held: Awaited<ReturnType<typeof holdWholeFileWhenFree>>;
  try {
    const warm = await postPrompt(`${label}-warm`);
    expect(warm.status, await warm.text()).toBe(200);
    held = await holdWholeFileWhenFree(route.root);
  } finally {
    idleTimerSpy.mockRestore();
  }
  const warmAuth = await fetch(`${server.url}/v1/context/prompt`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  expect(warmAuth.status).toBe(400);
  return { ...route, release: releaseOnce(held.release), entered: jobPosted, started: jobStarted };
}

describe('claudeHookTurn recall and shared task-state read on workers', () => {
  it('answers 504 deadline_exceeded on POST /v1/context/prompt when a shorter request deadline expires', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const { server, postPrompt, release } = await promptRoute('hook-route-b2');

    const stderr = captureStderr();
    const countsBefore = await hookHealth(server);
    // A read thread that boots inside the deadline would start the read; held, it stays unstarted on any host.
    const unstarted = heldPosts((job) => job.op === 'base.continuity');
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(SERVER_HELD_READ_DEADLINE_MS));
    try {
      const res = await postPrompt('s-route-b2', { 'x-claude-hippo-dedupe': 'off' });
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({
        error: expect.stringContaining('the store did not answer the read'),
        code: 'deadline_exceeded',
        requestId: res.headers.get('x-request-id'),
      });
      expect(unstarted.held.map(({ job }) => job.op)).toEqual(['base.continuity']);
    } finally {
      vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
      unstarted.release();
      release();
    }
    const lateOps = (): string[] =>
      stderr.flatMap((line) => /ran '([^']+)' past its request's deadline/.exec(line)?.[1] ?? []);
    const countsAfter = await hookHealth(server);
    expect(countsAfter.store_jobs_expired).toBe(countsBefore.store_jobs_expired + 1);
    expect(countsAfter.store_workers_replaced).toBe(countsBefore.store_workers_replaced);
    expect(countsAfter.handler_deadlines).toBe(countsBefore.handler_deadlines + 1);

    const ok = await postPrompt('s-route-b2');
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining(RECALL_PIN),
      },
    });
    expect(text).toContain(RECALL_HEADING);
    expect(lateOps()).toEqual([]);
  });

  it('stops a stalled ledger read at its budget while the store is held, and answers without it once the store is free', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    const route = await promptRoute('hook-route-i9');
    const stderr = captureStderr();
    const stalled = stalledLedgerRead(route, 's-route-i9', 'i9-stalled-ledger-read');
    const ownLines = (text: string): string[] =>
      stderr.filter((line) => line.includes('requestId=i9-stalled-ledger-read') && line.includes(text));
    try {
      await stalled.started();
      stalled.passBudget();
      await waitFor(() => ownLines(WORKER_STOPPED_LEDGER_READ).length > 0, {
        what: 'the store worker stopped the stalled ledger read at its budget while the store stayed held',
        timeoutMs: 3_000,
      });
      stalled.freeStore();
      const reply = await stalled.answered;
      expect(reply.status, reply.body).toBe(200);
      expect(reply.body).toContain(RECALL_PIN);
    } finally {
      route.release();
      await stalled.restore();
    }
    expect(ownLines(WORKER_STOPPED_LEDGER_READ)).toHaveLength(1);
    expect(ownLines('prompt hook ledger read stopped: it ran past its budget')).toHaveLength(1);
  });

  it('stops a stalled ledger read of POST /v1/context/prompt when its client closes the connection, and logs no warning', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    const { postPrompt, release, entered } = await promptRoute('hook-route-p3');
    const stderr = captureStderr();
    const client = new AbortController();
    try {
      const ledgerEntered = entered('ledger.lastSent');
      const gone = postPrompt('s-route-p3', {}, client.signal);
      const settled = Promise.allSettled([gone]);
      await Promise.race([ledgerEntered, settled]);
      client.abort();
      await settled;
      await waitFor(
        () => stderr.some((line) => line.includes('prompt hook ledger read stopped: its client closed the connection')),
        {
          what: 'the stalled ledger read stopped when the client closed the connection',
        },
      );
    } finally {
      release();
    }
    expect(
      stderr.filter(
        (line) =>
          (line.includes('prompt hook ledger') && (line.includes('warn:') || line.includes('failed:'))) ||
          line.includes(' failed: ') ||
          line.includes('failure reply not sent') ||
          line.includes(RECALL_FAILED) ||
          line.includes('request failed after'),
      ),
    ).toEqual([]);

    const ok = await postPrompt('s-route-p3-next');
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(text).toContain(RECALL_HEADING);
  });
});
