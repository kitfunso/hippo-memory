// The object rules hippo-memory/store-kit exports are the ones hippo.db's own writes follow.
import { describe, expect, it } from 'vitest';
import { objectMirror } from '../../src/domain/objects/lifecycle.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import {
  incidentOpenAudit,
  incidentResolveAudit,
  objectCloseAudit,
  objectCreateAudit,
  objectRowSpec,
  objectSupersedeAudit,
  objectTable,
  type ObjectByKind,
  type ObjectKind,
  type ObjectSave,
  type ObjectRowByKind,
  type SavableKind,
} from '../../src/entry/store-kit.js';
import { cachedStatement } from '../../src/db/statement-cache.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';

const TENANT = 'default';
const ACTOR = 'api_key:caller';
const AT = '2026-03-01T12:00:00.000Z';
const LATER = '2026-03-01T12:00:01.000Z';

type Fields<K extends SavableKind> = ObjectSave<K>['fields'];
type Keys = Record<string, string | number | boolean>;

interface Case<K extends SavableKind> {
  readonly kind: K;
  readonly fields: Fields<K>;
  readonly next: Fields<K>;
  /** The stored metadata, spelled out so a key a builder drops is seen. */
  readonly superseded: Keys;
  readonly created: Keys;
  readonly closed: Keys;
}

const mirrorOf = (source: ObjectKind) =>
  objectMirror({
    baseHalfLifeDays: 7,
    tenantId: TENANT,
    source,
    text: { content: `a ${source} for the object rules`, tags: [] },
    now: new Date(AT),
  });

function withDb<T>(root: string, read: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return read(db);
  } finally {
    closeHippoDb(db);
  }
}

function readBack<K extends ObjectKind>(root: string, kind: K, id: number): ObjectByKind[K] {
  const spec = objectRowSpec(kind);
  return withDb(root, (db) => {
    const sql = `SELECT ${spec.cols} FROM ${objectTable(kind)} WHERE id = ?`;
    // SAFETY: the SELECT names spec.cols, the columns the kind's row declares.
    const row = cachedStatement(db, sql).get(id) as ObjectRowByKind[K] | undefined;
    if (!row) throw new Error(`no ${kind} row ${id}`);
    return spec.rowTo(row);
  });
}

function auditOf(root: string, op: string, targetId: number) {
  const rows = withDb(root, (db) => auditRowsOn(db));
  const row = rows.find((r) => r.op === op && r.targetId === String(targetId));
  return row && { op: row.op, targetId: row.targetId, metadata: row.metadata };
}

async function save<K extends SavableKind>(root: string, kind: K, request: ObjectSave<K>) {
  const written = await sqliteStore(root).objects.saveObject(TENANT, kind, request);
  if ('refused' in written) throw new Error(`${kind} refused: ${written.refused}`);
  return written;
}

async function lifecycle<K extends SavableKind>(c: Case<K>): Promise<void> {
  const root = makeRoot('object-rules');
  const { kind } = c;
  const first = await save(root, kind, { mirror: mirrorOf(kind), fields: c.fields, actor: ACTOR, at: AT });
  expect(readBack(root, kind, first.id)).toEqual(first);

  const second = await save(root, kind, {
    mirror: mirrorOf(kind),
    fields: c.next,
    supersedesId: first.id,
    actor: ACTOR,
    at: LATER,
  });
  await sqliteStore(root).objects.closeObject(TENANT, kind, second.id, { from: ['active'], actor: ACTOR, at: LATER });

  const ids = { replaced: first.id, id: second.id, version: 2 };
  const expected = [
    { op: `${kind}_supersede`, targetId: String(first.id), metadata: c.superseded },
    { op: `${kind}_create`, targetId: String(second.id), metadata: c.created },
    { op: `${kind}_close`, targetId: String(second.id), metadata: c.closed },
  ];
  expect([
    objectSupersedeAudit(kind, ids, c.next),
    objectCreateAudit(kind, second.id, c.next, 2),
    objectCloseAudit(kind, second.id),
  ]).toStrictEqual(expected);
  expect([
    auditOf(root, `${kind}_supersede`, first.id),
    auditOf(root, `${kind}_create`, second.id),
    auditOf(root, `${kind}_close`, second.id),
  ]).toStrictEqual(expected);
}

// Each store is new, so the first object is id 1 and its successor id 2.
const decision: Case<'decision'> = {
  kind: 'decision',
  fields: { decisionText: 'use sqlite', context: undefined },
  next: { decisionText: 'use sqlite in WAL mode', context: 'readers' },
  superseded: { decision_id: 1, superseded_by: 2 },
  created: { decision_id: 2, has_context: true },
  closed: { decision_id: 2 },
};
const processCase: Case<'process'> = {
  kind: 'process',
  fields: { processName: 'release', description: undefined, steps: ['tag'] },
  next: { processName: 'release', description: 'how', steps: ['tag', 'publish'] },
  superseded: { process_id: 1, superseded_by: 2, new_version: 2 },
  created: { process_id: 2, version: 2, step_count: 2, has_description: true },
  closed: { process_id: 2 },
};
const policy: Case<'policy'> = {
  kind: 'policy',
  fields: { policyName: 'keys', policyText: 'rotate', validFrom: AT, validTo: null },
  next: { policyName: 'keys', policyText: 'rotate monthly', validFrom: AT, validTo: LATER },
  superseded: { policy_id: 1, superseded_by: 2, new_version: 2 },
  created: { policy_id: 2, version: 2, open_ended: false },
  closed: { policy_id: 2 },
};
const skill: Case<'skill'> = {
  kind: 'skill',
  fields: { name: 'bisect', instructions: 'halve', trigger: null },
  next: { name: 'bisect', instructions: 'halve again', trigger: 'a regression' },
  superseded: { skill_id: 1, superseded_by: 2, new_version: 2 },
  created: { skill_id: 2, version: 2, has_trigger: true },
  closed: { skill_id: 2 },
};
const brief: Case<'project_brief'> = {
  kind: 'project_brief',
  fields: { repo: 'hippo', summary: 'a memory store', receiptCount: undefined },
  next: { repo: 'hippo', summary: 'a memory store for agents', receiptCount: 3 },
  superseded: { brief_id: 1, superseded_by: 2, new_version: 2, refreshed: true, receipt_count: 3 },
  created: { repo: 'hippo', brief_id: 2, version: 2, refreshed: true, receipt_count: 3 },
  closed: { brief_id: 2 },
};
const note: Case<'customer_note'> = {
  kind: 'customer_note',
  fields: { customer: 'acme', note: 'prefers email' },
  next: { customer: 'acme', note: 'prefers chat' },
  superseded: { note_id: 1, superseded_by: 2, new_version: 2 },
  created: { note_id: 2, customer: 'acme', version: 2 },
  closed: { note_id: 2 },
};

describe('store-kit object rules', () => {
  it.each([
    ['decision', () => lifecycle(decision)],
    ['process', () => lifecycle(processCase)],
    ['policy', () => lifecycle(policy)],
    ['skill', () => lifecycle(skill)],
    ['project_brief', () => lifecycle(brief)],
    ['customer_note', () => lifecycle(note)],
  ])('reads a %s row and matches its supersede, create and close audit rows', (_kind, run) => run());

  it('matches the audit rows of an incident opened, resolved and closed', async () => {
    const root = makeRoot('object-rules');
    const { objects } = sqliteStore(root);
    const fields = { incidentText: 'disk full', context: 'ci', linkedMemoryIds: [] };
    const opened = await objects.saveObject(TENANT, 'incident', {
      mirror: mirrorOf('incident'),
      fields,
      actor: ACTOR,
      at: AT,
    });
    if ('refused' in opened) throw new Error(`incident refused: ${opened.refused}`);
    await objects.closeObject(TENANT, 'incident', opened.id, { text: 'cleared', actor: ACTOR, at: LATER });
    await objects.closeObject(TENANT, 'incident', opened.id, { from: ['resolved'], actor: ACTOR, at: LATER });

    const targetId = String(opened.id);
    const id = opened.id;
    const expected = [
      { op: 'incident_open', targetId, metadata: { incident_id: id, has_context: true, linked_memory_count: 0 } },
      { op: 'incident_resolve', targetId, metadata: { incident_id: id } },
      { op: 'incident_close', targetId, metadata: { incident_id: id } },
    ];
    expect([incidentOpenAudit(id, fields), incidentResolveAudit(id), objectCloseAudit('incident', id)]).toStrictEqual(
      expected,
    );
    expect(expected.map((e) => auditOf(root, e.op, id))).toStrictEqual(expected);
  });
});
