// tests/store/goal-push.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { pushGoal } from '../_helpers/root-forms.js';
import { outcomeOf } from '../_helpers/store-conformance.js';

describe('pushGoal + activeGoalsOf', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('b3-push');
  });
  function goalRowCount(): number {
    const db = openHippoDb(root);
    try {
      // SAFETY: the SELECT projects exactly one column, c, as a COUNT(*).
      return (db.prepare('SELECT COUNT(*) AS c FROM goal_stack').get() as { c: number }).c;
    } finally {
      closeHippoDb(db);
    }
  }

  it.each([
    ['refuses a parent goal owned by another tenant and writes no new row', 's1', 't2'],
    ['refuses a parent goal sitting in another session and writes no new row', 's2', 'default'],
  ] as const)('%s', async (_title, sessionId, tenantId) => {
    const parent = await pushGoal(root, { sessionId, tenantId, goalName: 'parent' });
    await expect(
      pushGoal(root, {
        sessionId: 's1',
        tenantId: 'default',
        goalName: 'child',
        parentGoalId: parent.id,
      }),
    ).rejects.toThrow(new Error(`parent goal ${parent.id} belongs to a different (tenant, session)`));
    expect(goalRowCount()).toBe(1);
  });

  it('type:assert:src/store/sqlite/sessions/goals.ts:assertParentInSession', async () => {
    const parents: string[] = [];
    for (const tenantId of ['default', 't2']) {
      for (const sessionId of ['s1', 's2']) {
        parents.push((await pushGoal(root, { sessionId, tenantId, goalName: 'p' })).id);
      }
    }
    const answers: string[] = [];
    for (const parentGoalId of [...parents, 'g_missing', '', undefined]) {
      const child = { sessionId: 's1', tenantId: 'default', goalName: 'child', parentGoalId };
      const rows = goalRowCount();
      const outcome = await outcomeOf(() => pushGoal(root, child));
      answers.push('error' in outcome ? `refused, ${goalRowCount() - rows} rows` : 'pushed');
    }
    expect(answers).toEqual(['pushed', ...Array(5).fill('refused, 0 rows'), 'pushed']);
  });
});
