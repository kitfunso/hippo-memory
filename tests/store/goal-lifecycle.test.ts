// tests/store/goal-lifecycle.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { pushGoal, completeGoal, resumeGoal, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';
import { createMemory } from '../../src/entry/memory.js';
import { writeGoalRecallLog } from '../../src/store/sqlite/sessions/goals.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';

describe('goal lifecycle', () => {
  let root: string;
  const ctx = { sessionId: 's1', tenantId: 'default' };
  beforeEach(() => {
    root = makeRoot('b3-life');
  });

  const goalsOf = () => sqliteStore(root).goals.sessionGoals(ctx.tenantId, ctx.sessionId);
  const statusesOf = async () => (await goalsOf()).map((g) => g.status);

  it('resumeGoal on a completed goal changes nothing, so the depth cap suspends no other goal', async () => {
    const a = await pushGoal(root, { ...ctx, goalName: 'a' });
    await pushGoal(root, { ...ctx, goalName: 'b' });
    await pushGoal(root, { ...ctx, goalName: 'c' });
    await completeGoal(root, a.id, { outcomeScore: 0.5 });
    await pushGoal(root, { ...ctx, goalName: 'd' });
    await resumeGoal(root, a.id);
    expect(await statusesOf()).toEqual(['completed', 'active', 'active', 'active']);
  });
});

describe('goal moves from any tenant', () => {
  it("change a goal only from the goal's own tenant, for any suspend, resume and complete", async () => {
    const root = makeRoot('goal-tenants');
    const goals = sqliteStore(root).goals;
    const tenants = ['default', 'acme', 'globex'] as const;
    const moves = new Map([
      ['suspend active', 'suspended'],
      ['resume suspended', 'active'],
    ]);
    const ops = arr(both(pick(tenants), pick(['suspend', 'resume', 'complete'] as const)), 1, 6);
    let run = 0;
    await forAll(0x1159, 25, both(pick(tenants), ops), async ([holder, list]) => {
      const sessionId = `goal-run-${run++}`;
      const goal = await goals.push(holder, { sessionId, goalName: 'ship it' });
      const recalled = { ...createMemory('recalled under the goal', { tenantId: holder }), strength: 0.5 };
      writeEntry(root, recalled);
      const log = { goalId: goal.id, memoryId: recalled.id, tenantId: holder, sessionId, score: 1 };
      onHandle(root, (db) => writeGoalRecallLog(db, [{ ...log, recalledAt: new Date().toISOString() }]));
      let status: string = 'active';
      for (const [actor, op] of list) {
        if (op === 'complete') await goals.complete(actor, goal.id, { outcomeScore: 0.9 });
        else await goals[op](actor, goal.id);
        if (actor === holder && status !== 'completed') {
          status = op === 'complete' ? 'completed' : (moves.get(`${op} ${status}`) ?? status);
        }
        const stored = (await goals.sessionGoals(holder, sessionId)).find((g) => g.id === goal.id);
        expect(stored?.status).toBe(status);
      }
      expect(readEntry(root, recalled.id, holder)?.strength).toBeCloseTo(status === 'completed' ? 0.55 : 0.5);
    });
  });
});
