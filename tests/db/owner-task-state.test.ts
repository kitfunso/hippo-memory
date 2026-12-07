// Two developers in one tenant and one project: each keyed store call sees and changes only its own owner's task state.
import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import type { SessionHandoff } from '../../src/base/session/handoff.js';
import { makeRoot } from '../_helpers/make-root.js';
import {
  clearActiveTaskSnapshot,
  closeTaskSnapshotsForSession,
  loadActiveTaskSnapshot,
  loadFreshActiveTaskSnapshot,
  loadLatestHandoff,
  writeSessionEndHandoff,
  saveActiveTaskSnapshot,
  saveSessionHandoff,
} from '../_helpers/root-forms.js';
import type { ContinuityKey } from '../../src/base/ports/store/types.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { outcomeOf } from '../_helpers/store-conformance.js';

const { sqliteStore } = sessionPerTest();

const T = 'default';
const A: ContinuityKey = { owner: 'alice', project: ['p'] };
const PARTIAL: readonly ContinuityKey[] = [
  { owner: 'alice', project: [] },
  { owner: '', project: ['p'] },
  { owner: 'alice', project: [''] },
];

let home: string;

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function snap(task: string, session = 's1') {
  return { task, summary: `${task} summary`, nextStep: `${task} next`, sessionId: session };
}

function handoff(summary: string, sessionId = 's1'): Omit<SessionHandoff, 'updatedAt'> {
  return { version: 1, sessionId, summary };
}

function statusOf(id: number): string {
  // SAFETY: one TEXT column by primary key.
  return withDb(
    (db) => (db.prepare(`SELECT status FROM task_snapshots WHERE id = ?`).get(id) as { status: string }).status,
  );
}

function handoffRows(
  sessionId: string,
): Array<{ summary: string; owner_subject: string | null; origin_project: string | null }> {
  // SAFETY: the SELECT names exactly these three columns.
  return withDb(
    (db) =>
      db
        .prepare(`SELECT summary, owner_subject, origin_project FROM session_handoffs WHERE session_id = ? ORDER BY id`)
        .all(sessionId) as Array<{ summary: string; owner_subject: string | null; origin_project: string | null }>,
  );
}

beforeEach(() => {
  home = makeRoot('owner-task-state');
});

describe('a partial key matches nothing and writes nothing', () => {
  for (const key of PARTIAL) {
    it(`owner '${key.owner}', project [${key.project.join(',')}]`, async () => {
      const own = saveActiveTaskSnapshot(home, T, snap('mine'), A);
      saveSessionHandoff(home, T, handoff('mine'), A);
      expect(loadActiveTaskSnapshot(home, T, A)?.id).toBe(own.id);
      expect(loadActiveTaskSnapshot(home, T, key)).toBeNull();
      expect(loadFreshActiveTaskSnapshot(home, T, { sessionId: 's1' }, key)).toBeNull();
      expect(loadLatestHandoff(home, T, 's1', {}, key)).toBeNull();
      expect(() => saveActiveTaskSnapshot(home, T, snap('x'), key)).toThrow(/owner and a project/);
      await expect(closeTaskSnapshotsForSession(home, T, 's1', 'session-ended', key)).rejects.toThrow(
        /owner and a project/,
      );
      expect(() => saveSessionHandoff(home, T, handoff('x'), key)).toThrow(/owner and a project/);
      expect(() => writeSessionEndHandoff(home, { tenantId: T, sessionId: 's1', evidence: null, key })).toThrow(
        /owner and a project/,
      );
      expect(statusOf(own.id)).toBe('active');
      expect(handoffRows('s1')).toHaveLength(1);
    });
  }
});

describe('catalogue rows: a write on a shared store names its owner', () => {
  it('type:assert:src/store/sqlite/sessions/task-snapshots.ts:assertKeyedOnSharedStore', async () => {
    const answers: boolean[] = [];
    for (const sharedStore of [false, true]) {
      home = makeRoot(`owner-task-state-shared-${sharedStore}`, { config: { sharedStore } });
      const refuses = async (write: () => void): Promise<boolean> => {
        const outcome = await outcomeOf(async () => write());
        return 'error' in outcome && outcome.error.includes('a shared store keeps one task snapshot per owner');
      };
      answers.push(await refuses(() => saveActiveTaskSnapshot(home, T, snap('unkeyed'))));
      for (const key of [null, A, ...PARTIAL]) {
        answers.push(await refuses(() => sqliteStore(home).sessions.save(T, 'snapshot', snap('keyed'), key)));
      }
      answers.push(await refuses(() => clearActiveTaskSnapshot(home, T)));
    }
    const keyed = Array(1 + PARTIAL.length).fill(false);
    expect(answers).toEqual([false, false, ...keyed, false, true, true, ...keyed, true]);
  });
});
