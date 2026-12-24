// Sleep and `audit --fix` share one rule: a short note a person typed only warns; automatic junk goes.
import { afterEach, describe, expect, it } from 'vitest';
import { auditMemories } from '../../src/base/memory/memory-audit.js';
import { sleepWholeStore } from '../../src/api/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) removeDir(r);
});
const { writeEntry, readEntry, apiCtx } = sessionPerTest();

const TYPED = ['Use pnpm', 'WIP: keep the old parser until v3', 'ビルドはWSLで'];
const automatic = (content: string) => createMemory(content, { source: 'capture', confidence: 'observed' });

describe("a person's short note", () => {
  it('stays through sleep, while the same text captured automatically goes', async () => {
    const root = makeRoot('typed-notes');
    roots.push(root);
    const typed = TYPED.map((text) => createMemory(text));
    const junk = TYPED.map((text) => automatic(`${text}.`));
    for (const e of [...typed, ...junk]) writeEntry(root, e);

    await sleepWholeStore(apiCtx(root, 'default', { subject: 'sleep-test', role: 'admin' }), { noShare: true });

    expect(typed.map((e) => readEntry(root, e.id)?.content)).toEqual(TYPED);
    expect(junk.map((e) => readEntry(root, e.id))).toEqual(junk.map(() => null));
  });

  it('is a warning for `audit --fix`, which removes errors only', () => {
    const rows = [createMemory('Use pnpm'), automatic('Use yarn')];
    const severities = auditMemories(rows, new Set()).issues.map((i) => i.severity);
    expect(severities).toEqual(['warning', 'error']);
  });
});
