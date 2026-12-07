// tests/store/goal-push.test.ts
import { describe, it, expect, beforeEach } from 'vitest';

const activeGoalsOf = (root: string, opts: { sessionId: string; tenantId: string }) =>
  activeGoalsWithPolicies(root, opts).goals;
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { activeGoalsWithPolicies, pushGoal } from '../_helpers/root-forms.js';
import { outcomeOf } from '../_helpers/store-conformance.js';

describe('pushGoal + activeGoalsOf', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('b3-push');
  });

  it('push then list returns the new goal as active', async () => {
    const goal = await pushGoal(root, {
      sessionId: 's1',
      tenantId: 'default',
      goalName: 'review auth code',
    });
    expect(goal.id).toMatch(/^g_/);
    expect(goal.status).toBe('active');

    const active = activeGoalsOf(root, { sessionId: 's1', tenantId: 'default' });
    expect(active).toHaveLength(1);
    expect(active[0].goalName).toBe('review auth code');
  });

  it('isolates goals across sessions and tenants', async () => {
    await pushGoal(root, { sessionId: 's1', tenantId: 'default', goalName: 'A' });
    await pushGoal(root, { sessionId: 's2', tenantId: 'default', goalName: 'B' });
    await pushGoal(root, { sessionId: 's1', tenantId: 't2', goalName: 'C' });
    expect(activeGoalsOf(root, { sessionId: 's1', tenantId: 'default' })[0].goalName).toBe('A');
    expect(activeGoalsOf(root, { sessionId: 's2', tenantId: 'default' })[0].goalName).toBe('B');
    expect(activeGoalsOf(root, { sessionId: 's1', tenantId: 't2' })[0].goalName).toBe('C');
  });

  it('attaches retrieval policy when provided (no FK error)', async () => {
    const g = await pushGoal(root, {
      sessionId: 's1',
      tenantId: 'default',
      goalName: 'with policy',
      policy: { policyType: 'error-prioritized', errorPriority: 2.0 },
    });
    expect(g.retrievalPolicyId).toMatch(/^rp_[0-9a-f]{16}$/);
    expect(activeGoalsOf(root, { sessionId: 's1', tenantId: 'default' })[0].retrievalPolicyId).toBe(
      g.retrievalPolicyId,
    );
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

  it('refuses a parent goal id that does not exist and writes no row', async () => {
    await expect(
      pushGoal(root, {
        sessionId: 's1',
        tenantId: 'default',
        goalName: 'child',
        parentGoalId: 'g_missing',
      }),
    ).rejects.toThrow(new Error('parent goal not found: g_missing'));
    expect(goalRowCount()).toBe(0);
  });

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
