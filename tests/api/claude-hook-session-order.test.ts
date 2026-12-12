import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { getHippoDbPath } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { readDeliveryEvents } from '../_helpers/delivery-events.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const PIN = 'the pin a turn the caller left must not book';
const SESSION = 's-order';
const SESSION_KEY = `default\0${SESSION}`;

afterEach(() => {
  vi.unstubAllEnvs();
});

function deliveryEventCount(root: string): number {
  const db = new DatabaseSync(getHippoDbPath(root), { readOnly: true });
  try {
    return readDeliveryEvents(db, 'default', SESSION).length;
  } finally {
    db.close();
  }
}

function sessionTurn(root: string, sessionTurns: SerialQueues<string>): ClaudeHookTurn {
  const cwd = dirname(root);
  return {
    stdinText: JSON.stringify({ session_id: SESSION, prompt: 'what next', cwd, hook_event_name: 'UserPromptSubmit' }),
    project: resolveProjectIdentity(cwd),
    scope: null,
    recall: { on: false, budgetMs: 4000, pause: recallPause(), within: () => apiCtx(root) },
    dedupe: true,
    sessionTurns,
  };
}

describe('claudeHookTurn session order', () => {
  it('runs no turn whose request passed its deadline while it waited behind a turn of its session, so a retry still gets the pins', async () => {
    vi.stubEnv('HIPPO_HOME', makeRoot('hook-order-home'));
    const root = makeRoot('hook-order');
    writeEntry(root, { ...createMemory(PIN), pinned: true });
    const broken = makeRoot('hook-order-broken', { init: false });
    writeFileSync(join(broken, 'hippo.db'), 'this file is not a database');
    const sessionTurns = new SerialQueues<string>();
    const ahead = claudeHookTurn(apiCtx(broken), sessionTurn(root, sessionTurns));
    const left = new AbortController();
    const waiting = claudeHookTurn({ ...apiCtx(root), signal: left.signal }, sessionTurn(root, sessionTurns));
    left.abort(new DeadlineExceededError('the request passed its deadline'));
    await expect(ahead).rejects.toThrow();
    await expect(waiting).rejects.toThrow(DeadlineExceededError);
    expect(await claudeHookTurn(apiCtx(root), sessionTurn(root, sessionTurns))).toContain(PIN);
  });

  it('writes the delivery event of a turn that sent nothing before the next turn of its session starts', async () => {
    vi.stubEnv('HIPPO_HOME', makeRoot('hook-order-home'));
    const root = makeRoot('hook-order-empty', { config: { deliveryLedger: { enabled: true } } });
    const sessionTurns = new SerialQueues<string>();
    const signal = new AbortController().signal;
    let seenByNextTurn: Promise<number> | undefined;
    vi.spyOn(signal, 'throwIfAborted').mockImplementation(() => {
      seenByNextTurn ??= sessionTurns.run(SESSION_KEY, async () => deliveryEventCount(root));
    });

    expect(await claudeHookTurn({ ...apiCtx(root), signal }, sessionTurn(root, sessionTurns))).toBe('');
    expect(await seenByNextTurn).toBe(1);
  });

  it('tells a session its last booking failed until a later booking saves, and keeps only the newest 4096 failed bookings', async () => {
    const queues = new SerialQueues<string>();
    const failedBooking = async (): Promise<boolean> => false;
    for (let i = 0; i <= 4096; i++) {
      await queues.run(`s${i}`, async () => undefined, failedBooking);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(await queues.run('s0', async (failed) => failed)).toBe(false);
    expect(await queues.run('s1', async (failed) => failed)).toBe(true);
    expect(
      await queues.run(
        's1',
        async (failed) => failed,
        async () => undefined,
      ),
    ).toBe(true);
    expect(
      await queues.run(
        's1',
        async (failed) => failed,
        async () => true,
      ),
    ).toBe(true);
    expect(await queues.run('s1', async (failed) => failed)).toBe(false);
  });
});
