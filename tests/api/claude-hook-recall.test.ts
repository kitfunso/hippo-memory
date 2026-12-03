import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { DeadlineError } from '../../src/base/util/deadline.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { apiCtx, type FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const RECALL_HEADING = '## Prompt-Relevant Memory';
const PIN = 'the pin a failed recall keeps';
const RECALLED = 'the deploy needs a signed release tag first';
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

type Continuity = FullContext['store']['continuity'];

function captureStderr(): string[] {
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  onTestFinished(() => stderr.mockRestore());
  return lines;
}

function hookTurn(
  root: string,
  within: ClaudeHookTurn['recall']['within'],
  budgetMs = 4000,
  pause = recallPause(),
): ClaudeHookTurn {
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
    recall: { on: true, budgetMs, pause, within },
    dedupe: false,
  };
}

describe('claudeHookTurn recall', () => {
  it(
    'pauses recall after a recall that misses its own deadline, ' +
      'even when the clock still reads inside the budget, and says so on stderr',
    async () => {
      vi.stubEnv('HIPPO_HOME', makeRoot('hook-recall-late-home'));
      vi.stubEnv('HIPPO_LOG', 'warn');
      const root = makeRoot('hook-recall-late', { config: RECALL_ON });
      writeEntry(root, { ...createMemory(PIN), pinned: true });
      const turn = hookTurn(root, () => {
        throw new DeadlineError(1);
      });
      const stderr = captureStderr();
      const text = await claudeHookTurn(apiCtx(root), turn);
      expect(text).toContain(PIN);
      expect(turn.recall.pause.paused(Date.now())).toBe(true);
      const late = stderr.filter((line) => line.includes(LATE_RECALL));
      expect(late).toHaveLength(1);
      expect(late[0]).toContain('4000 ms');
    },
  );

  it('reads the store task state once per turn when prompt recall is on', async () => {
    vi.stubEnv('HIPPO_HOME', makeRoot('hook-recall-b3-home'));
    const root = makeRoot('hook-recall-b3', { config: RECALL_ON });
    writeEntry(root, { ...createMemory(PIN), pinned: true });
    writeEntry(root, createMemory(RECALLED));
    const base = apiCtx(root);
    let reads = 0;
    const count =
      (continuity: Continuity): Continuity =>
      (...args) => {
        reads += 1;
        return continuity(...args);
      };
    const ctx: FullContext = { ...base, store: { ...base.store, continuity: count(base.store.continuity) } };
    const turn = hookTurn(root, () => ({
      ...base,
      store: { ...base.store, continuity: count(base.store.continuity) },
    }));
    try {
      const text = await claudeHookTurn(ctx, turn);
      expect(text).toContain(PIN);
      expect(text).toContain(RECALL_HEADING);
      expect(reads).toBe(1);
    } finally {
      await base.store.close();
    }
  });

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
