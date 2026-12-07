/**
 * E2 decision first-class object — store-layer tests.
 * Docs: docs/plans/2026-05-28-e2-decision-object.md
 *
 * Covers what only decisions have; the shared lifecycle rules run per kind in typed-object-store.test.ts.
 * 1. saveDecision creates both the memory mirror and the decisions row
 * 2. a supersede that loses its race after the preflight is a ConflictError (409)
 * 3. saveDecision without context: bare memory content, has_context false
 * 4. loadDecisions status filter; status 'active' excludes non-active
 * 5. resolveActiveDecisionIdByMemory (row id first-class, null legacy/superseded)
 * 6. a superseding saveDecision weakens the replaced memory in the same write and halves its half-life once,
 *    however often it is weakened; a named memory that is missing or another tenant's refuses the whole save
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { loadDecisions, type SaveDecisionOptions } from '../../src/domain/objects/decisions.js';
import { ConflictError } from '../../src/base/errors/api-errors.js';
import { mapApiError } from '../../src/api/error-reply.js';
import { makeRoot } from '../_helpers/make-root.js';
import { deleteEntry } from '../_helpers/root-forms.js';
import { loadConfig } from '../../src/host/config-file.js';
import { saveDecision } from '../../src/entry/testing.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

const { writeEntry, readEntry, objectsAt } = sessionPerTest();

/**
 * Typed wrappers around DatabaseSyncLike's untyped get/all and JSON.parse.
 * Every call site below supplies T for a SELECT column list (or JSON
 * payload written by saveDecision/audit logging under test) directly at
 * the call, so the shape is established there, not assumed blind.
 */
function getRow<T>(db: DatabaseSyncLike, sql: string, ...params: unknown[]): T {
  // SAFETY: see doc comment above.
  return db.prepare(sql).get(...params) as T;
}
function allRows<T>(db: DatabaseSyncLike, sql: string, ...params: unknown[]): T[] {
  // SAFETY: see doc comment above.
  return db.prepare(sql).all(...params) as T[];
}

function countRows(home: string, table: string): number {
  const db = openHippoDb(home);
  try {
    return getRow<{ c: number }>(db, `SELECT COUNT(*) as c FROM ${table}`).c;
  } finally {
    closeHippoDb(db);
  }
}

describe('decisions store (first-class object)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('decisions');
  });

  it('a supersede that loses its race after the preflight is a ConflictError (409), like the other five save paths', async () => {
    const prior = await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      decisionText: 'ship on fridays',
    });
    const db = openHippoDb(home);
    try {
      // The trigger stands in for a concurrent writer: the preflight sees an active row, the UPDATE changes nothing.
      db.exec(
        `CREATE TRIGGER lose_supersede_race BEFORE UPDATE OF status ON decisions BEGIN SELECT RAISE(IGNORE); END`,
      );
    } finally {
      closeHippoDb(db);
    }
    let thrown: unknown;
    try {
      await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        decisionText: 'ship on tuesdays',
        supersedesDecisionId: prior.id,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConflictError);
    expect(mapApiError(thrown).status).toBe(409);
    expect(countRows(home, 'decisions')).toBe(1);
  });

  const save = (opts: SaveDecisionOptions, tenantId = 'default') =>
    saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, tenantId, opts);
  const plainMemory = (tags: string[], tenantId = 'default') =>
    createMemory('use Postgres', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      tags,
      confidence: 'verified',
      source: 'decision',
      tenantId,
    });
  const counts = () => ['decisions', 'memories', 'audit_log'].map((table) => countRows(home, table));

  it('a decision whose mirror memory was deleted still supersedes, and the memory stays gone', async () => {
    const first = await save({ decisionText: 'use Postgres' });
    expect(deleteEntry(home, first.memoryId!)).toBe(true);

    const second = await save({ decisionText: 'use SQLite', supersedesDecisionId: first.id });

    expect(second.status).toBe('active');
    expect(countRows(home, 'memories')).toBe(1);
    expect((await loadDecisions(objectsAt(home), 'default', { status: 'superseded' })).map((d) => d.id)).toEqual([
      first.id,
    ]);
  });

  it('a save weakens the replaced and the named memory with it, or refuses whole when the name is not held, for any saves', async () => {
    let run = 0;
    const names = ['none', 'held', 'foreign', 'absent'] as const;
    await forAll(0x1196, 15, arr(both(int(-1, 3), pick(names)), 1, 5), async (steps) => {
      const tenant = `dec_${run}`;
      const held = plainMemory(['billing'], tenant);
      const foreign = plainMemory(['billing'], `other_${run++}`);
      writeEntry(home, held);
      writeEntry(home, foreign);
      const named = { none: undefined, held: held.id, foreign: foreign.id, absent: 'mem_absent' };
      const active: { id: number; memoryId: string }[] = [];
      const stale = new Set<string>();
      for (const [pickIndex, name] of steps) {
        const replaced = pickIndex < 0 || active.length === 0 ? undefined : active[pickIndex % active.length];
        const weakensMemoryId = named[name];
        const before = counts();
        const outcome = await save(
          { decisionText: 'use SQLite', supersedesDecisionId: replaced?.id, weakensMemoryId },
          tenant,
        ).then(
          (saved) => ({ answer: 'saved', saved }),
          (error: Error) => ({ answer: error.name, saved: undefined }),
        );
        const refused = name === 'foreign' || name === 'absent';
        if (!refused && outcome.saved !== undefined) {
          if (replaced !== undefined) {
            active.splice(active.indexOf(replaced), 1);
            stale.add(replaced.memoryId);
          }
          if (weakensMemoryId !== undefined) stale.add(weakensMemoryId);
          active.push({ id: outcome.saved.id, memoryId: outcome.saved.memoryId! });
        }
        const wrote = counts().some((count, index) => count !== before[index]);
        const live = (await loadDecisions(objectsAt(home), tenant, { status: 'active' })).map((d) => d.id);
        const db = openHippoDb(home);
        try {
          const rows = allRows<{ id: string }>(
            db,
            `SELECT id FROM memories WHERE confidence = 'stale' AND tenant_id IN (?, ?) ORDER BY id`,
            tenant,
            foreign.tenantId,
          );
          expect({
            stale: rows.map((row) => row.id),
            answer: outcome.answer,
            wrote,
            active: live.sort((a, b) => a - b),
          }).toEqual({
            stale: [...stale].sort(),
            answer: refused ? 'NotFoundError' : 'saved',
            wrote: !refused,
            active: active.map((d) => d.id).sort((a, b) => a - b),
          });
        } finally {
          closeHippoDb(db);
        }
      }
    });
  });

  it('a memory named by any number of saves is halved once, from any tier and with or without the tag', async () => {
    const tiers = ['verified', 'observed', 'inferred', 'stale'] as const;
    await forAll(
      0x1178,
      20,
      both(both(int(1, 400), pick(tiers)), both(pick([false, true]), int(1, 4))),
      async (input) => {
        const [[halfLifeDays, confidence], [tagged, times]] = input;
        const memory = {
          ...plainMemory(tagged ? ['billing', 'superseded'] : ['billing']),
          halfLifeDays,
          confidence,
        };
        writeEntry(home, memory);
        for (let i = 0; i < times; i++) await save({ decisionText: 'use SQLite', weakensMemoryId: memory.id });
        const stored = readEntry(home, memory.id)!;
        const halved = tagged && confidence === 'stale' ? halfLifeDays : Math.max(1, Math.floor(halfLifeDays / 2));
        expect({ halfLifeDays: stored.halfLifeDays, confidence: stored.confidence, tags: stored.tags }).toEqual({
          halfLifeDays: halved,
          confidence: 'stale',
          tags: ['billing', 'superseded'],
        });
      },
    );
  });
});
