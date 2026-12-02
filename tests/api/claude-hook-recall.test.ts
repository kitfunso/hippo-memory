import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { DeadlineError } from '../../src/base/util/deadline.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const RECALL_HEADING = '## Prompt-Relevant Memory';
const PIN = 'the pin a failed recall keeps';
const LATE_RECALL = 'prompt recall missed its deadline';
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };

afterEach(() => {
  vi.unstubAllEnvs();
});

function brokenRoot(): string {
  const root = makeRoot('hook-recall-broken', { init: false });
  writeFileSync(join(root, 'hippo.db'), 'this file is not a database');
  return root;
}

function hookTurn(root: string, within: ClaudeHookTurn['recall']['within']): ClaudeHookTurn {
  const stdinText = JSON.stringify({
    session_id: 's-1',
    prompt: 'what does the deploy need first',
    cwd: dirname(root),
    hook_event_name: 'UserPromptSubmit',
  });
  return {
    stdinText,
    project: resolveProjectIdentity(dirname(root)),
    scope: null,
    recall: { on: true, budgetMs: 4000, pause: recallPause(), within },
    dedupe: false,
  };
}

describe('claudeHookTurn recall', () => {
  it.each([
    ['its own deadline', (): Error => new DeadlineError(1)],
    ["a store worker's deadline", (): Error => new DeadlineExceededError('the store worker passed the deadline')],
  ])(
    'pauses recall after a recall that misses %s, even when the clock still reads inside the budget, and says so on stderr',
    async (_missed, missed) => {
      vi.stubEnv('HIPPO_HOME', makeRoot('hook-recall-late-home'));
      vi.stubEnv('HIPPO_LOG', 'warn');
      const root = makeRoot('hook-recall-late', { config: RECALL_ON });
      writeEntry(root, { ...createMemory(PIN), pinned: true });
      const turn = hookTurn(root, () => {
        throw missed();
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      onTestFinished(() => stderr.mockRestore());
      const text = await claudeHookTurn(apiCtx(root), turn);
      expect(text).toContain(PIN);
      expect(turn.recall.pause.paused(Date.now())).toBe(true);
      const late = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(LATE_RECALL));
      expect(late).toHaveLength(1);
      expect(late[0]).toContain('4000 ms');
    },
  );

  it('a recall that fails sends the pins alone, and a pins read that fails fails the turn', async () => {
    vi.stubEnv('HIPPO_HOME', makeRoot('hook-recall-home'));
    const root = makeRoot('hook-recall', { config: RECALL_ON });
    writeEntry(root, { ...createMemory(PIN), pinned: true });
    writeEntry(root, createMemory('the deploy needs a signed release tag first'));
    const broken = brokenRoot();
    const text = await claudeHookTurn(
      apiCtx(root),
      hookTurn(root, () => apiCtx(broken)),
    );
    expect(text).toContain(PIN);
    expect(text).not.toContain(RECALL_HEADING);
    await expect(
      claudeHookTurn(
        apiCtx(broken),
        hookTurn(root, () => apiCtx(root)),
      ),
    ).rejects.toThrow();
  });
});
