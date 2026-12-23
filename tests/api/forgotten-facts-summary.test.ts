// A summary quotes its facts: once a person has removed every one, the summary and its text go too.
import { beforeEach, describe, expect, it } from 'vitest';
import { conflictResolve } from '../../src/api/memories/conflicts.js';
import { forget, reject } from '../../src/api/memories/forget.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { runConsolidation } from '../../src/domain/consolidate/sleep.js';
import { loadConfig } from '../../src/host/config-file.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeChild, makeSummary } from '../_helpers/dag-rebuild.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { listMemoryConflicts, replaceDetectedConflicts } from '../_helpers/root-forms-parts/conflicts.js';
import { loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { supersedeNow } from '../_helpers/supersede-now.js';

pinClock();

let root: string;
beforeEach(() => {
  root = makeRoot('forgotten-facts');
});

const FACTS = ['the vault code is 4471', 'the vault is on floor two', 'the vault opens at nine'];

/** A profile over a summary over three facts, as sleep leaves them; every text names the vault. */
function seed(owner: string | null = null) {
  const profile = { ...makeSummary('profile: the vault code is 4471'), dagLevel: 3 };
  const summary = { ...makeSummary('summary: the vault code is 4471'), dagParentId: profile.id };
  const facts: MemoryEntry[] = FACTS.map((text) => ({ ...makeChild(summary.id, text), owner }));
  for (const row of [profile, summary, ...facts]) writeEntry(root, row);
  return { profile, summary, facts };
}

const vaultRows = () => loadAllEntries(root, 'default').filter((e) => e.content.includes('vault'));

/** One sleep whose model echoes its prompt, so a rebuilt text quotes exactly what it was shown. */
const sleep = () =>
  runConsolidation(sqliteStore(root), {
    strength: PRODUCTION_STRENGTH,
    now: FIXED_NOW,
    config: loadConfig(root),
    tenantId: 'default',
    llm: { send: async ({ prompt }) => ({ ok: true, text: prompt }) },
  });

describe('forgetting the facts under a summary', () => {
  it.each(['sqlite', 'port-only'])('removes the summary and the profile with the last fact (%s)', async (kind) => {
    const { facts } = seed();
    const ctx = kind === 'sqlite' ? apiCtx(root) : { ...apiCtx(root), store: portOnlyStore(root, ['dagReads']) };

    for (const fact of facts) await forget(ctx, fact.id);

    expect(vaultRows()).toEqual([]);
  });

  it('removes a summary that records no writer when a member forgets their own facts', async () => {
    const { facts } = seed('ada');
    const member = apiCtx(root, 'default', { subject: 'api_key:ada', role: 'member', owner: 'ada' });

    for (const fact of facts) await forget(member, fact.id);

    expect(vaultRows()).toEqual([]);
  });

  it('keeps a summary with facts left, whose text loses the forgotten one at the next sleep', async () => {
    const { summary, facts } = seed();

    await forget(apiCtx(root), facts[0]!.id);
    await sleep();

    const rebuilt = readEntry(root, summary.id)!.content;
    expect(rebuilt).toContain('floor two');
    expect(rebuilt).not.toContain('4471');
  });

  it('keeps a summary in a restricted scope that still has facts', async () => {
    const scope = 'slack:private:C1';
    const summary = { ...makeSummary('summary of the channel'), scope };
    const facts = FACTS.map((text) => ({ ...makeChild(summary.id, text), scope }));
    for (const row of [summary, ...facts]) writeEntry(root, row);

    await forget(apiCtx(root), facts[0]!.id);

    expect(readEntry(root, summary.id)).not.toBeNull();
  });

  it('keeps the text of a summary whose facts were superseded, not forgotten', async () => {
    const { summary, facts } = seed();
    const ctx = apiCtx(root);

    for (const [n, fact] of facts.entries()) await supersedeNow(ctx, fact.id, `newer note ${n}`);
    await sleep();

    expect(readEntry(root, summary.id)?.content).toBe(summary.content);
  });

  it('removes the summary when reject takes its last live fact', async () => {
    const { summary, facts } = seed();
    const ctx = apiCtx(root);
    for (const fact of facts.slice(1)) await forget(ctx, fact.id);

    await reject(ctx, { memoryId: parseMemoryId(facts[0]!.id), reason: 'wrong' });

    expect(readEntry(root, summary.id)).toBeNull();
  });

  it('removes the summary when a resolved conflict forgets its last live fact', async () => {
    const { summary, facts } = seed();
    const ctx = apiCtx(root);
    for (const fact of facts.slice(1)) await forget(ctx, fact.id);
    const winner = makeChild('', 'the safe code is 9020');
    writeEntry(root, { ...winner, dagParentId: null });
    replaceDetectedConflicts(root, [{ memoryAId: facts[0]!.id, memoryBId: winner.id, reason: 'codes', score: 0.9 }]);
    const [conflict] = await listMemoryConflicts(root);

    await conflictResolve(ctx, conflict!.id, { keepId: winner.id, forget: true });

    expect(readEntry(root, summary.id)).toBeNull();
  });
});
