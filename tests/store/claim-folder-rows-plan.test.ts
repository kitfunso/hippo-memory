// The look for a folder's old notes runs on every hook, so it must not read the whole global store.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { claimFolderRows } from '../../src/store/sqlite/index.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';

it('finds the notes under a plain folder name by tenant and name', () => {
  const root = makeRoot('claim-plan-store');
  const folder = path.join(makeRoot('claim-plan-folder', { init: false }), 'reports');
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.git', 'config'), '[core]\n\tbare = false\n');
  // The clock of a Windows disk can run some milliseconds ahead of the one a note is dated by.
  const created = new Date(Date.now() + 60_000).toISOString();
  writeEntry(root, { ...createMemory('the Friday pack means the claims list'), created, originProject: 'reports' });
  const { reads } = recordStatements(() => claimFolderRows(root, folder, { globalRoot: root }));
  const look = reads.find(({ sql }) => sql.includes('source_session_id AS session'));
  expect(look?.rows).toBe(1);
  // SAFETY: EXPLAIN QUERY PLAN answers one row per step, its text in `detail`.
  const plan = onHandle(root, (db) => db.prepare(`EXPLAIN QUERY PLAN ${look?.sql}`).all(...(look?.params ?? []))) as {
    detail: string;
  }[];
  const steps = plan.map((step) => step.detail);
  expect(steps.join('\n')).toMatch(/tenant_id=\? AND origin_project=\?/);
  expect(steps.filter((step) => step.startsWith('SCAN memories'))).toEqual([]);
});
