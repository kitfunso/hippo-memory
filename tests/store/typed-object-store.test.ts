import { describe, it, expect, beforeEach } from 'vitest';
import { Layer } from '../../src/base/memory/entry.js';
import { closeHippoDb } from '../../src/db/index.js';
import type { CustomerNote, Decision, Policy, Process, Skill } from '../../src/base/records/object-types.js';
import { loadCustomerNotes, CUSTOMER_NOTE } from '../../src/domain/objects/customer-notes.js';
import { SKILL } from '../../src/domain/objects/skills.js';
import { loadPolicies, POLICY } from '../../src/domain/objects/policies.js';
import { loadProjectBriefs, PROJECT_BRIEF } from '../../src/domain/objects/project-briefs.js';
import { PROCESS } from '../../src/domain/objects/processes.js';
import { loadDecisions, DECISION } from '../../src/domain/objects/decisions.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { writeEntryThenFail } from '../_helpers/failing-write.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { deleteEntry } from '../_helpers/root-forms.js';

import { closeObject, objectById, listObjects } from '../../src/domain/objects/lifecycle.js';
import { CLI_ACTOR } from '../../src/base/scope/actor.js';
import { cliSave } from '../_helpers/cli-save-site.js';
import { saveCustomerNote, saveDecision, savePolicy, saveProjectBrief } from '../../src/entry/testing.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { objectsAt, sessionDb } = sessionPerTest();

let home: string;
beforeEach(() => {
  home = makeRoot('typed-object-store');
});

function countRows(table: string): number {
  const db = sessionDb(home);
  try {
    // SAFETY: `SELECT COUNT(*) as c` always returns exactly one row shaped { c: number }.
    return (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
  } finally {
    closeHippoDb(db);
  }
}

function auditRows(op: string, targetId: number): Array<{ metadata_json: string }> {
  const db = sessionDb(home);
  try {
    // SAFETY: the SELECT projects exactly one TEXT column, metadata_json.
    return db
      .prepare(`SELECT metadata_json FROM audit_log WHERE op = ? AND target_id = ?`)
      .all(op, String(targetId)) as Array<{ metadata_json: string }>;
  } finally {
    closeHippoDb(db);
  }
}

describe('project_briefs table', () => {
  it('SAVEPOINT atomicity: a mirror write that throws rolls back the memory and adds no row', () => {
    const m0 = countRows('memories');
    const t0 = countRows('project_briefs');
    const mirror = createMemory('default project_brief', {
      tags: ['project_brief'],
      layer: Layer.Semantic,
      confidence: 'verified',
      source: 'project_brief',
      tenantId: 'default',
    });
    expect(() => writeEntryThenFail(home, mirror)).toThrow('forced');
    expect(countRows('memories')).toBe(m0);
    expect(countRows('project_briefs')).toBe(t0);
  });
});

/** A typed row reduced to what the shared lifecycle owns; `body` is the kind's own text field. */
interface View {
  readonly id: number;
  readonly memoryId: string | null;
  readonly status: string;
  readonly supersededBy: number | null;
  readonly supersededAt: string | null;
  readonly closedAt: string | null;
  readonly version: number | null;
  readonly changeSummary: string | null;
  readonly body: string;
}

type Superseding = CustomerNote | Skill | Policy | Process | Decision;

function view(row: Superseding, body: string): View {
  return {
    id: row.id,
    memoryId: row.memoryId,
    status: row.status,
    supersededBy: row.supersededBy,
    supersededAt: row.supersededAt,
    closedAt: row.closedAt,
    version: 'version' in row ? row.version : null,
    changeSummary: 'changeSummary' in row ? row.changeSummary : null,
    body,
  };
}

interface Revision {
  readonly supersedes?: number;
  readonly changeSummary?: string;
}

interface Lineage {
  readonly kind: string;
  readonly table: string;
  save(tenant: string, body: string, rev?: Revision): Promise<View>;
  close(id: number): Promise<View>;
  byId(id: number): Promise<View | null>;
  activeIds(): Promise<number[]>;
}

const note = (n: CustomerNote): View => view(n, n.note);
const skill = (s: Skill): View => view(s, s.instructions);
const policy = (p: Policy): View => view(p, p.policyText);
const proc = (p: Process): View => view(p, p.steps.join(' '));
const decision = (d: Decision): View => view(d, d.decisionText);
const ids = (rows: ReadonlyArray<{ id: number }>): number[] => rows.map((r) => r.id);

const CUSTOMER_NOTES: Lineage = {
  kind: 'customer_note',
  table: 'customer_notes',
  save: async (tenant, body, rev = {}) =>
    note(
      await saveCustomerNote(objectsAt(home), loadConfig(home).defaultHalfLifeDays, tenant, {
        customer: 'c',
        note: body,
        changeSummary: rev.changeSummary,
        supersedesNoteId: rev.supersedes,
      }),
    ),
  close: async (id) =>
    note(
      await closeObject(objectsAt(home), CUSTOMER_NOTE, { tenantId: 'default', id, actor: CLI_ACTOR, now: evalNow() }),
    ),
  byId: async (id) => {
    const r = await objectById(objectsAt(home), CUSTOMER_NOTE, 'default', id);
    return r && note(r);
  },
  activeIds: async () => ids(await loadCustomerNotes(objectsAt(home), 'default', { customer: 'c', status: 'active' })),
};

const SKILLS: Lineage = {
  kind: 'skill',
  table: 'skills',
  save: async (tenant, body, rev = {}) =>
    skill(
      await cliSave(home, tenant, SKILL, {
        skillName: 'P',
        instructions: body,
        changeSummary: rev.changeSummary,
        supersedesSkillId: rev.supersedes,
      }),
    ),
  close: async (id) =>
    skill(await closeObject(objectsAt(home), SKILL, { tenantId: 'default', id, actor: CLI_ACTOR, now: evalNow() })),
  byId: async (id) => {
    const r = await objectById(objectsAt(home), SKILL, 'default', id);
    return r && skill(r);
  },
  activeIds: async () => ids(await listObjects(objectsAt(home), SKILL, 'default', { status: 'active' })),
};

const POLICIES: Lineage = {
  kind: 'policy',
  table: 'policies',
  save: async (tenant, body, rev = {}) =>
    policy(
      await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, tenant, {
        policyName: 'P',
        policyText: body,
        changeSummary: rev.changeSummary,
        supersedesPolicyId: rev.supersedes,
      }),
    ),
  close: async (id) =>
    policy(await closeObject(objectsAt(home), POLICY, { tenantId: 'default', id, actor: CLI_ACTOR, now: evalNow() })),
  byId: async (id) => {
    const r = await objectById(objectsAt(home), POLICY, 'default', id);
    return r && policy(r);
  },
  activeIds: async () => ids(await loadPolicies(objectsAt(home), 'default', { status: 'active' })),
};

const PROCESSES: Lineage = {
  kind: 'process',
  table: 'processes',
  save: async (tenant, body, rev = {}) =>
    proc(
      await cliSave(home, tenant, PROCESS, {
        processName: 'P',
        steps: body.split(' '),
        changeSummary: rev.changeSummary,
        supersedesProcessId: rev.supersedes,
      }),
    ),
  close: async (id) =>
    proc(await closeObject(objectsAt(home), PROCESS, { tenantId: 'default', id, actor: CLI_ACTOR, now: evalNow() })),
  byId: async (id) => {
    const r = await objectById(objectsAt(home), PROCESS, 'default', id);
    return r && proc(r);
  },
  activeIds: async () => ids(await listObjects(objectsAt(home), PROCESS, 'default', { status: 'active' })),
};

const DECISIONS: Lineage = {
  kind: 'decision',
  table: 'decisions',
  save: async (tenant, body, rev = {}) =>
    decision(
      await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, tenant, {
        decisionText: body,
        supersedesDecisionId: rev.supersedes,
      }),
    ),
  close: async (id) =>
    decision(
      await closeObject(objectsAt(home), DECISION, { tenantId: 'default', id, actor: CLI_ACTOR, now: evalNow() }),
    ),
  byId: async (id) => {
    const r = await objectById(objectsAt(home), DECISION, 'default', id);
    return r && decision(r);
  },
  activeIds: async () => ids(await loadDecisions(objectsAt(home), 'default', { status: 'active' })),
};

const counts = (k: Lineage): number[] => [countRows(k.table), countRows('memories')];

async function reload(k: Lineage, id: number): Promise<View> {
  const r = await k.byId(id);
  expect(r).not.toBeNull();
  return r!;
}

const LINEAGES: readonly Lineage[] = [CUSTOMER_NOTES, SKILLS, POLICIES, PROCESSES, DECISIONS];
const only = (...kinds: string[]): Lineage[] => LINEAGES.filter((k) => kinds.includes(k.kind));

describe.each(only('customer_note', 'skill'))('$kind supersede and close', (k) => {
  it('supersede chain v1 -> v2 -> v3: predecessor flips, only the head is active, one supersede audit', async () => {
    const v1 = await k.save('default', 'alpha one');
    const v2 = await k.save('default', 'beta two', { supersedes: v1.id, changeSummary: 'revised' });
    const v3 = await k.save('default', 'gamma three', { supersedes: v2.id });
    expect([v1.version, v2.version, v3.version]).toEqual([1, 2, 3]);
    expect(v2.changeSummary).toBe('revised');
    expect(v2.id).not.toBe(v1.id);
    expect(v2.status).toBe('active');
    expect(v2.supersededBy).toBeNull();
    expect(v2.body).toBe('beta two');
    const reV1 = await reload(k, v1.id);
    expect(reV1.status).toBe('superseded');
    expect(reV1.supersededBy).toBe(v2.id);
    expect(reV1.supersededBy).not.toBe(reV1.id);
    expect(reV1.supersededAt).not.toBeNull();
    expect(await k.activeIds()).toEqual([v3.id]);
    const rows = auditRows(`${k.kind}_supersede`, v1.id);
    expect(rows.length).toBe(1);
    // SAFETY: a supersede audit row's metadata is the flat object the shared lifecycle writes.
    const meta = JSON.parse(rows[0].metadata_json) as { superseded_by: number; new_version?: number };
    expect(meta.superseded_by).toBe(v2.id);
    expect(meta.new_version).toBe(2);
  });
});

describe.each(only('policy'))('$kind supersede and close', (k) => {
  it('supersede CAS: an already-superseded or missing target throws and writes nothing', async () => {
    const v1 = await k.save('default', 'alpha one');
    await k.save('default', 'beta two', { supersedes: v1.id });
    const before = counts(k);
    await expect(k.save('default', 'gamma three', { supersedes: v1.id })).rejects.toThrow(/not active/);
    await expect(k.save('default', 'ghost', { supersedes: 99999 })).rejects.toThrow(/not found/);
    expect(counts(k)).toEqual(before);
  });

  it('self-supersede preflight: superseding id 1 on an empty store throws not found and writes nothing', async () => {
    const before = counts(k);
    await expect(k.save('default', 'self ref', { supersedes: 1 })).rejects.toThrow(/not found/);
    expect(counts(k)).toEqual(before);
  });
});

describe.each(only('customer_note', 'skill', 'process', 'decision'))('$kind supersede and close', (k) => {
  it('close flips active -> closed with one close audit; missing, closed and superseded rows refuse', async () => {
    await expect(k.close(77777)).rejects.toThrow(/not found/);
    const c = await k.save('default', 'alpha one');
    const closed = await k.close(c.id);
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();
    expect(auditRows(`${k.kind}_close`, c.id).length).toBe(1);
    await expect(k.close(c.id)).rejects.toThrow(/not active/);
    const v1 = await k.save('default', 'beta two');
    await k.save('default', 'gamma three', { supersedes: v1.id });
    await expect(k.close(v1.id)).rejects.toThrow(/not active/);
  });
});

describe.each(only('decision'))('$kind supersede and close', (k) => {
  it('ON DELETE SET NULL: forgetting the mirrors orphans both versions, which stay loadable and active-listed', async () => {
    const v1 = await k.save('default', 'alpha one');
    const v2 = await k.save('default', 'beta two', { supersedes: v1.id });
    deleteEntry(home, v1.memoryId!);
    deleteEntry(home, v2.memoryId!);
    const reV1 = await reload(k, v1.id);
    expect(reV1.memoryId).toBeNull();
    expect(reV1.status).toBe('superseded');
    expect(reV1.supersededBy).toBe(v2.id);
    const reV2 = await reload(k, v2.id);
    expect(reV2.memoryId).toBeNull();
    expect(reV2.status).toBe('active');
    expect(reV2.body).toBe('beta two');
    expect(await k.activeIds()).toContain(v2.id);
  });
});

/** Casts a deliberately bad status past the type so the store's run-time check is what rejects it. */
function unchecked<S extends string | undefined>(status: string): S {
  // SAFETY: only used to send an invalid status the store must refuse.
  return status as S;
}

interface Listing {
  readonly kind: string;
  readonly states: ReadonlySet<string>;
  readonly expected: readonly string[];
  save(tenant: string, body: string): Promise<number>;
  list(tenant: string, status?: string): Promise<number[]>;
  found(tenant: string, id: number): Promise<boolean>;
}

const LISTINGS: readonly Listing[] = [
  {
    kind: 'customer_note',
    states: CUSTOMER_NOTE.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) =>
      (await saveCustomerNote(objectsAt(home), loadConfig(home).defaultHalfLifeDays, t, { customer: 'c', note: body }))
        .id,
    list: async (t, s) =>
      ids(await loadCustomerNotes(objectsAt(home), t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), CUSTOMER_NOTE, t, id)) !== null,
  },
  {
    kind: 'skill',
    states: SKILL.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) =>
      (
        await cliSave(home, t, SKILL, {
          skillName: 'P',
          instructions: body,
        })
      ).id,
    list: async (t, s) =>
      ids(await listObjects(objectsAt(home), SKILL, t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), SKILL, t, id)) !== null,
  },
  {
    kind: 'policy',
    states: POLICY.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) =>
      (
        await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, t, {
          policyName: 'P',
          policyText: body,
        })
      ).id,
    list: async (t, s) => ids(await loadPolicies(objectsAt(home), t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), POLICY, t, id)) !== null,
  },
  {
    kind: 'project_brief',
    states: PROJECT_BRIEF.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) =>
      (await saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, t, { repo: 'r', summary: body }))
        .id,
    list: async (t, s) =>
      ids(await loadProjectBriefs(objectsAt(home), t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), PROJECT_BRIEF, t, id)) !== null,
  },
  {
    kind: 'process',
    states: PROCESS.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) => (await cliSave(home, t, PROCESS, { processName: 'P', steps: [body] })).id,
    list: async (t, s) =>
      ids(await listObjects(objectsAt(home), PROCESS, t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), PROCESS, t, id)) !== null,
  },
  {
    kind: 'decision',
    states: DECISION.states,
    expected: ['active', 'superseded', 'closed'],
    save: async (t, body) =>
      (await saveDecision(objectsAt(home), loadConfig(home).defaultHalfLifeDays, t, { decisionText: body })).id,
    list: async (t, s) => ids(await loadDecisions(objectsAt(home), t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), DECISION, t, id)) !== null,
  },
];

describe.each(LISTINGS)('$kind reads', (k) => {
  it('are tenant-scoped, and an unknown status filter is rejected', async () => {
    const a = await k.save('tenant-a', 'a-row');
    await k.save('tenant-b', 'b-row');
    expect(await k.list('tenant-a')).toEqual([a]);
    expect((await k.list('tenant-b')).length).toBe(1);
    expect(await k.list('tenant-c')).toEqual([]);
    expect(await k.found('tenant-b', a)).toBe(false);
    expect(await k.found('tenant-a', a)).toBe(true);
    await expect(k.list('default', 'retired')).rejects.toThrow(/status must be one of/);
    for (const s of k.expected) expect(k.states.has(s)).toBe(true);
  });
});
