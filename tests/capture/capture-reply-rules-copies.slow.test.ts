import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { runCapture } from '../../src/surface/capture/command.js';
import { type SessionTurn } from '../../src/surface/capture/transcript.js';
import { USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

describe('capture keeps what a person says in reply', () => {
  let scratch: string;
  let root: string;

  const capture = (turns: SessionTurn[], fromStart?: boolean) =>
    runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: turns,
      fromStart,
      dryRun: false,
      global: false,
    });
  const rows = () => loadAllEntries(root, 'default');
  const user = (text: string): SessionTurn => ({ role: 'user', text });
  const done: SessionTurn = { role: 'assistant', text: 'Added the retry and its test.' };

  beforeEach(() => {
    scratch = makeRoot('reply-rules', { init: false });
    root = join(scratch, 'project', '.hippo');
    initTestStore(root);
    const global = join(scratch, 'global');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
  });

  it('a rule replaces a held copy only when it is of its project and not a pinned rule of the person, for any copy', async () => {
    const bit = (n: number, k: number): boolean => Math.floor(n / 2 ** k) % 2 === 1;
    const copies = Array.from({ length: 64 }, (_, n) => ({
      pinned: bit(n, 0),
      tagged: bit(n, 1),
      project: bit(n, 2) ? 'billing' : 'project',
      source: bit(n, 3) ? 'cli' : 'capture',
      confidence: bit(n, 4) ? ('inferred' as const) : ('observed' as const),
      superseded: bit(n, 5),
    }));
    const heldAs = (p: string, pin: boolean, tag: boolean, isLive: boolean) => `${p} ${pin} ${tag} ${isLive}`;
    for (const [run, copy] of copies.entries()) {
      const { pinned, tagged, project, source, confidence, superseded } = copy;
      const rule = `Use \`pnpm${run}\` instead of \`npm\``;
      writeEntry(root, {
        ...createMemory(rule, { source, confidence, pinned, tags: tagged ? [USER_RULE_TAG] : [] }),
        originProject: project,
        supersededBy: superseded ? 'mem_a_later_copy' : null,
      });
      await capture([done, user(`${rule}.`)], false);
      const ownCopy = project === 'project' && source === 'capture' && confidence === 'observed' && !superseded;
      const replaced = ownCopy && (!pinned || !tagged);
      const expected = [heldAs(project, pinned, tagged, !replaced && !superseded)];
      if (replaced) expected.push(heldAs('project', true, true, true));
      const held = rows()
        .filter((e) => e.content === rule)
        .map((e) => heldAs(e.originProject ?? '', e.pinned, e.tags.includes(USER_RULE_TAG), e.supersededBy === null));
      expect({ count: held.length, rows: held.sort() }, JSON.stringify(copy)).toEqual({
        count: expected.length,
        rows: expected.sort(),
      });
    }
  });
});
