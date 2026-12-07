// A store already at CURRENT_SCHEMA_VERSION must open write-free: same-value
// meta upserts on every open turned a concurrent writer into a locked read.
import { describe, it, expect, beforeEach } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { recordStatements, STORE_OPEN } from '../_helpers/count-statements.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initStore } from '../_helpers/env-global-opens.js';
import { both, forAll, int, pick } from '../_helpers/property.js';
// Statements that need the write lock; a caught one waits out the lock holder, which only a clock would show.
const NEEDS_WRITE_LOCK =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|BEGIN|SAVEPOINT|VACUUM)\b|PRAGMA (user_version|schema_version) =/;

let root: string;

beforeEach(() => {
  root = makeRoot('open-write-free', { init: false });
});

describe('openHippoDb on an already-current store is write-free', () => {
  it('opens any current store, whatever rows it holds, with no write and with its busy wait set before journal_mode', async () => {
    initStore(root);
    closeHippoDb(openHippoDb(root));
    const layers = [Layer.Buffer, Layer.Episodic, Layer.Semantic];
    let written = 0;
    await forAll(105, 8, both(int(0, 3), both(pick(layers), int(1, 3))), ([rows, [layer, opens]]) => {
      for (let i = 0; i < rows; i++) {
        writeEntry(
          root,
          createMemory(`write-free open row ${written++}`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer }),
        );
      }
      const outcomes = new Set<string>();
      for (let i = 0; i < opens; i++) {
        const { result: db, statements } = recordStatements(() => openHippoDb(root));
        closeHippoDb(db);
        const busy = statements.findIndex((sql) => STORE_OPEN.test(sql));
        const journal = statements.findIndex((sql) => sql.startsWith('PRAGMA journal_mode'));
        if (statements.some((sql) => NEEDS_WRITE_LOCK.test(sql))) outcomes.add('wrote on open');
        else if (busy < 0 || (journal >= 0 && journal < busy)) outcomes.add('journal_mode before the busy wait');
        else outcomes.add('write-free, busy wait first');
      }
      expect([...outcomes].join()).toBe('write-free, busy wait first');
    });
  });
});
