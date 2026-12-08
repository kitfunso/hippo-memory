/**
 * v38 E2-provenance: graph entity/relation provenance is anchored to the authoritative
 * E2 object (decision/policy/customer-note/project-brief), not the decaying memory
 * mirror. An in-force E2 object STAYS in the entities/relations tables after its mirror
 * memory is forgotten or consolidation-pruned.
 * Docs: docs/plans/2026-06-03-graph-e2-provenance.md
 *
 * Real DB, no mocks (mirrors tests/graph/graph-extract.server.test.ts + tests/store/graph-store.test.ts).
 * The success criterion is asserted by querying the entities/relations TABLES directly,
 * not via recall (recall surfacing of mirror-less nodes is an out-of-scope follow-up).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { closeObject } from '../../src/domain/objects/lifecycle.js';
import { CLI_ACTOR } from '../../src/base/scope/actor.js';
import { DECISION } from '../../src/domain/objects/decisions.js';
import { extractGraph } from '../../src/domain/graph/extract.js';
import { insertEntityAt } from '../_helpers/graph-seed.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { deleteEntry } from '../_helpers/root-forms.js';
import { saveDecision, savePolicy } from '../../src/entry/testing.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { SourceObjectRef } from '../../src/base/ports/store/graph.js';
import { Seeder } from '../_helpers/schema-fill.js';
import { outcomeOf } from '../_helpers/store-conformance.js';

const { sqliteStore, objectsAt } = sessionPerTest();

const T = 'default';

type EntityRow = {
  id: number;
  name: string;
  memory_id: string | null;
  source_object_type: string | null;
  source_object_id: number | null;
};

type RelationRow = {
  id: number;
  from_entity_id: number;
  to_entity_id: number;
  rel_type: string;
  memory_id: string | null;
  source_object_type: string | null;
  source_object_id: number | null;
};

/** Raw rows straight out of the entities table (the success criterion is a TABLE query). */
function entityRows(home: string): EntityRow[] {
  const db = openHippoDb(home);
  try {
    // SAFETY: db.prepare().all() is typed `unknown[]` (node:sqlite has no
    // generic overload); the SELECT column list above matches EntityRow
    // field-for-field.
    return db
      .prepare(`SELECT id, name, memory_id, source_object_type, source_object_id FROM entities ORDER BY id`)
      .all() as EntityRow[];
  } finally {
    closeHippoDb(db);
  }
}

// SAFETY: types outside the union, as a caller outside TypeScript can send them, to prove the runtime check.
const sourceObjectNamed = (type: string, id: number): SourceObjectRef => ({ type, id }) as SourceObjectRef;
const OBJECT_TABLES = {
  decision: 'decisions',
  policy: 'policies',
  customer: 'customer_notes',
  project: 'project_briefs',
};

function relationRows(home: string): RelationRow[] {
  const db = openHippoDb(home);
  try {
    // SAFETY: db.prepare().all() is typed `unknown[]` (node:sqlite has no
    // generic overload); the SELECT column list above matches RelationRow
    // field-for-field.
    return db
      .prepare(
        `SELECT id, from_entity_id, to_entity_id, rel_type, memory_id, source_object_type, source_object_id FROM relations ORDER BY id`,
      )
      .all() as RelationRow[];
  } finally {
    closeHippoDb(db);
  }
}

describe('graph provenance is anchored to the first-class object, not its memory mirror', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('graph-e2-prov');
  });

  it('a closed E2 object is excluded from the graph (status, not mirror presence, drives exclusion)', async () => {
    const keep = await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      decisionText: 'Keep this active decision',
    });
    const gone = await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      decisionText: 'Retire this one',
    });
    await closeObject(objectsAt(home), DECISION, { tenantId: T, id: gone.id, actor: CLI_ACTOR, now: evalNow() });

    await extractGraph(sqliteStore(home), T);
    const ents = entityRows(home);
    expect(ents.length).toBe(1);
    expect(ents[0].source_object_id).toBe(keep.id);
    expect(ents.some((e) => e.source_object_id === gone.id)).toBe(false);
  });

  it('the all-null guard: inserting an entity with neither memory nor source_object ABORTs', () => {
    // helper-level rejection.
    expect(() => insertEntityAt(home, T, { entityType: 'system', name: 'x' })).toThrow(
      /needs a memory or a source object/i,
    );
    // direct raw SQL with both null -> the BEFORE INSERT trigger ABORTs.
    const db = openHippoDb(home);
    try {
      expect(() =>
        db
          .prepare(
            `INSERT INTO entities(tenant_id, entity_type, name, memory_id, source_kind, source_object_type, source_object_id, created_at)
         VALUES (?, 'system', 'x', NULL, 'distilled', NULL, NULL, ?)`,
          )
          .run(T, new Date().toISOString()),
      ).toThrow(/needs a memory or a (complete )?source object/i);
    } finally {
      closeHippoDb(db);
    }
  });

  it('supersedes + references edges survive a mirror forget on an endpoint', async () => {
    // A policy referenced by a decision, and a decision superseded by a successor. Forget
    // the successor's mirror (a supersedes-edge endpoint) AND the referencing decision's
    // mirror; both edges must still be present (anchored to their source objects).
    const policy = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'Data Retention Policy',
      policyText: 'Delete logs after 90 days',
    });
    const v1 = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'Access Control Policy',
      policyText: 'least privilege v1',
    });
    const v2 = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'Access Control Policy',
      policyText: 'least privilege v2',
      supersedesPolicyId: v1.id,
    });
    const decision = await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      decisionText: 'Adopt the Data Retention Policy across all services',
    });

    // Forget the successor (v2) mirror AND the decision mirror.
    deleteEntry(home, v2.memoryId!);
    deleteEntry(home, decision.memoryId!);

    await extractGraph(sqliteStore(home), T);
    const rels = relationRows(home);
    const sup = rels.find((r) => r.rel_type === 'supersedes')!;
    const ref = rels.find((r) => r.rel_type === 'references')!;

    // supersedes edge: present, anchored to the successor (policy v2) object, mirror gone.
    expect(sup.memory_id).toBeNull();
    expect(sup.source_object_type).toBe('policy');
    expect(sup.source_object_id).toBe(v2.id);

    // references edge: present, anchored to the decision object, mirror gone.
    expect(ref.memory_id).toBeNull();
    expect(ref.source_object_type).toBe('decision');
    expect(ref.source_object_id).toBe(decision.id);

    // The referenced policy entity is still there with a live mirror.
    const policyEnt = entityRows(home).find(
      (e) => e.source_object_id === policy.id && e.source_object_type === 'policy',
    )!;
    expect(policyEnt.memory_id).not.toBeNull();
  });

  it('a stale-missing mirror is tolerated when a valid object is present (rebuild not rolled back)', async () => {
    // The extraction race: a memory id that no longer exists (forgotten mid-rebuild) but a valid
    // source object. insertEntity must anchor to the object (memory_id null), NOT throw - else a
    // mirror forgotten during a rebuild would roll back the WHOLE tenant rebuild.
    const policy = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'Retention',
      policyText: 'p',
    });
    const ent = insertEntityAt(home, T, {
      entityType: 'policy',
      name: 'Retention',
      memoryId: parseMemoryId('sem_doesnotexist'),
      sourceObject: { type: 'policy', id: policy.id },
    });
    expect(ent.memoryId).toBeNull(); // dead mirror pointer dropped
    expect(ent.sourceObjectId).toBe(policy.id); // anchored to the object
    // a stale-missing mirror with NO object still throws (no provenance to fall back on).
    expect(() =>
      insertEntityAt(home, T, { entityType: 'system', name: 'x', memoryId: parseMemoryId('sem_doesnotexist') }),
    ).toThrow(/not found/i);
  });

  it('type:assert:src/store/sqlite/graph/graph-writes.ts:assertSourceObjectUsable', async () => {
    const cases: [string, number, boolean][] = [];
    const db = openHippoDb(home);
    try {
      const seeder = new Seeder(db);
      for (const [type, table] of Object.entries(OBJECT_TABLES)) {
        const rows = [
          [T, 'active'],
          [T, 'superseded'],
          [T, 'closed'],
          ['other', 'active'],
        ];
        for (const [tenantId, status] of rows) {
          const given = new Map([
            ['tenant_id', tenantId!],
            ['status', status!],
            ['memory_id', null],
          ]);
          const row = seeder.row(table, given);
          cases.push([type, Number(row.get('id')), tenantId === T && status !== 'closed']);
        }
        cases.push([type, 99999, false]);
      }
    } finally {
      closeHippoDb(db);
    }
    const decisionId = cases[0]![1];
    for (const type of ['memory', '', 'Decision', 'decision ', '__proto__', 'constructor', 'toString']) {
      cases.push([type, decisionId, false]);
    }
    const answers: [string, number, boolean][] = [];
    for (const [type, id] of cases) {
      const sourceObject = sourceObjectNamed(type, id);
      const outcome = await outcomeOf(async () =>
        insertEntityAt(home, T, { entityType: 'system', name: `object ${answers.length}`, sourceObject }),
      );
      answers.push([type, id, !('error' in outcome)]);
    }
    expect(answers).toEqual(cases);
    expect(entityRows(home)).toHaveLength(cases.filter(([, , usable]) => usable).length);
  });
});
