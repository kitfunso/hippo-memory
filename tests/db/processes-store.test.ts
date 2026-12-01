import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { objectById } from '../../src/domain/objects/lifecycle.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import {
  PROCESS,
  validateProcessSteps,
  MAX_PROCESS_STEPS,
  MAX_PROCESS_STEP_LEN,
} from '../../src/domain/objects/processes.js';
import { makeRoot } from '../_helpers/make-root.js';
import { objectsAt } from '../_helpers/objects-at.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { cliSave } from '../_helpers/cli-save-site.js';

function countRows(home: string, table: string): number {
  const db = openHippoDb(home);
  try {
    // SAFETY: `SELECT COUNT(*) as c` always returns exactly one row shaped { c: number }.
    return (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
  } finally {
    closeHippoDb(db);
  }
}

describe('processes store (first-class object)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('processes');
  });
  afterEach(() => removeDir(home));

  it('saveProcess without steps/description: bare name content', async () => {
    const proc = await cliSave(home, 'default', PROCESS, {
      processName: 'Empty',
      steps: [],
    });
    expect(proc.steps).toEqual([]);
    expect(proc.description).toBeNull();
    const db = openHippoDb(home);
    try {
      // SAFETY: proc.memoryId is the id just returned by saveProcess's memory
      // mirror write, so the row exists with a content column.
      const memRow = db.prepare(`SELECT content FROM memories WHERE id = ?`).get(proc.memoryId!) as { content: string };
      expect(memRow.content).toBe('Empty');
    } finally {
      closeHippoDb(db);
    }
  });

  it('steps validation: rejects non-array / non-string / empty / cap breaches; trims-then-stores', async () => {
    expect(() => validateProcessSteps('not an array')).toThrow(/must be an array/);
    expect(() => validateProcessSteps([1, 2])).toThrow(/not a string/);
    expect(() => validateProcessSteps(['ok', '   '])).toThrow(/must not be blank/);
    expect(() => validateProcessSteps(Array(MAX_PROCESS_STEPS + 1).fill('x'))).toThrow(/step cap/);
    expect(() => validateProcessSteps(['y'.repeat(MAX_PROCESS_STEP_LEN + 1)])).toThrow(/must be at most/);
    // trim-then-store: a padded step is stored trimmed.
    expect(validateProcessSteps(['  spaced  '])).toEqual(['spaced']);

    const proc = await cliSave(home, 'default', PROCESS, {
      processName: 'Trim',
      steps: ['  lead/trail  '],
    });
    expect(proc.steps).toEqual(['lead/trail']);
    expect((await objectById(objectsAt(home), PROCESS, 'default', proc.id))!.steps).toEqual(['lead/trail']);
    // saveProcess rejects bad steps and writes nothing.
    const before = countRows(home, 'processes');
    await expect(
      cliSave(home, 'default', PROCESS, {
        processName: 'Bad',
        steps: ['', 'x'],
      }),
    ).rejects.toThrow(/must not be blank/);
    expect(countRows(home, 'processes')).toBe(before);
  });

  it('a damaged steps column reads as no steps and warns once per shape', async () => {
    const proc = await cliSave(home, 'default', PROCESS, {
      processName: 'Damaged',
      steps: ['a'],
    });
    const other = await cliSave(home, 'default', PROCESS, {
      processName: 'WrongShape',
      steps: ['a'],
    });
    const db = openHippoDb(home);
    try {
      db.prepare(`UPDATE processes SET steps = '[private-step' WHERE id = ?`).run(proc.id);
      db.prepare(`UPDATE processes SET steps = '{"a":1}' WHERE id = ?`).run(other.id);
    } finally {
      closeHippoDb(db);
    }

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let logged: string;
    try {
      expect((await objectById(objectsAt(home), PROCESS, 'default', proc.id))!.steps).toEqual([]);
      expect((await objectById(objectsAt(home), PROCESS, 'default', other.id))!.steps).toEqual([]);
      logged = stderr.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      stderr.mockRestore();
    }
    expect(logged).toMatch(new RegExp(`processes\\.steps is not valid JSON.* id=${proc.id} column=steps`));
    expect(logged).toMatch(new RegExp(`processes\\.steps is wrong shape.* id=${other.id} column=steps`));
    expect(logged).not.toContain('private-');
  });
});
