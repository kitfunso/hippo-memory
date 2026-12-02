import { afterEach, describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import type { Context } from '../../src/api/types.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { cleanups, holdWholeFile, newRoot, onDb, patientStore, undoAll } from '../_helpers/store-worker-server.js';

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
