import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const PIN = 'the pin a turn the caller left must not book';

afterEach(() => {
  vi.unstubAllEnvs();
});

function sessionTurn(root: string, sessionTurns: SerialQueues<string>): ClaudeHookTurn {
  const cwd = dirname(root);
  return {
    stdinText: JSON.stringify({ session_id: 's-order', prompt: 'what next', cwd, hook_event_name: 'UserPromptSubmit' }),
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
});
