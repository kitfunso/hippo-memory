// Store rules every typed object shares, one table row per kind; a rule only one kind has stays in its <kind>-store test.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { closeHippoDb } from '../../src/db/index.js';
import type {
  CustomerNote,
  Decision,
  Policy,
  Process,
  ProjectBrief,
  Skill,
} from '../../src/base/records/object-types.js';
import { loadCustomerNotes, CUSTOMER_NOTE } from '../../src/domain/objects/customer-notes.js';
import { SKILL } from '../../src/domain/objects/skills.js';
import { loadPolicies, POLICY } from '../../src/domain/objects/policies.js';
import { loadProjectBriefs, PROJECT_BRIEF } from '../../src/domain/objects/project-briefs.js';
import { PROCESS } from '../../src/domain/objects/processes.js';
import { loadDecisions, DECISION } from '../../src/domain/objects/decisions.js';
import { openIncident, INCIDENT } from '../../src/domain/objects/incidents.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { deleteEntry, readEntry } from '../_helpers/root-forms.js';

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

type Superseding = CustomerNote | Skill | Policy | ProjectBrief | Process | Decision;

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
  /** Audit op prefix and the noun in the supersede trigger's message. */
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
const brief = (b: ProjectBrief): View => view(b, b.summary);
const proc = (p: Process): View => view(p, p.steps.join(' '));
const decision = (d: Decision): View => view(d, d.decisionText);
const ids = (rows: ReadonlyArray<{ id: number }>): number[] => rows.map((r) => r.id);

const LINEAGES: readonly Lineage[] = [
  {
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
        await closeObject(objectsAt(home), CUSTOMER_NOTE, {
          tenantId: 'default',
          id,
          actor: CLI_ACTOR,
          now: evalNow(),
        }),
      ),
    byId: async (id) => {
      const r = await objectById(objectsAt(home), CUSTOMER_NOTE, 'default', id);
      return r && note(r);
    },
    activeIds: async () =>
      ids(await loadCustomerNotes(objectsAt(home), 'default', { customer: 'c', status: 'active' })),
  },
  {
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
  },
  {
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
  },
  {
    kind: 'project_brief',
    table: 'project_briefs',
    save: async (tenant, body, rev = {}) =>
      brief(
        await saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, tenant, {
          repo: 'r',
          summary: body,
          changeSummary: rev.changeSummary,
          supersedesBriefId: rev.supersedes,
        }),
      ),
    close: async (id) =>
      brief(
        await closeObject(objectsAt(home), PROJECT_BRIEF, {
          tenantId: 'default',
          id,
          actor: CLI_ACTOR,
          now: evalNow(),
        }),
      ),
    byId: async (id) => {
      const r = await objectById(objectsAt(home), PROJECT_BRIEF, 'default', id);
      return r && brief(r);
    },
    activeIds: async () => ids(await loadProjectBriefs(objectsAt(home), 'default', { status: 'active', repo: 'r' })),
  },
  {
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
  },
  {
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
  },
];

describe.each(LINEAGES)('$kind supersede and close', (k) => {
  const counts = (): number[] => [countRows(k.table), countRows('memories')];
  const reload = async (id: number): Promise<View> => {
    const r = await k.byId(id);
    expect(r).not.toBeNull();
    return r!;
  };

  it('self-supersede preflight: superseding id 1 on an empty store throws not found and writes nothing', async () => {
    const before = counts();
    await expect(k.save('default', 'self ref', { supersedes: 1 })).rejects.toThrow(/not found/);
    expect(counts()).toEqual(before);
  });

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

  it('a superseded and a closed row leave their memory stale and marked, in the store and in its file', async () => {
    const v1 = await k.save('default', 'alpha one');
    const v2 = await k.save('default', 'beta two', { supersedes: v1.id });
    const fresh = readEntry(home, v2.memoryId!)!;
    expect(fresh.confidence).toBe('verified');
    await k.close(v2.id);
    for (const [id, tag] of [
      [v1.memoryId!, 'superseded'],
      [v2.memoryId!, 'invalidated'],
    ]) {
      const memory = readEntry(home, id)!;
      expect([memory.confidence, memory.tags.at(-1)]).toEqual(['stale', tag]);
      expect(memory.halfLifeDays).toBe(Math.floor(fresh.halfLifeDays / 2));
      expect(readFileSync(join(home, 'semantic', `${id}.md`), 'utf8')).toContain('confidence: stale');
    }
  });

  it('ON DELETE SET NULL: forgetting the mirrors orphans both versions, which stay loadable and active-listed', async () => {
    const v1 = await k.save('default', 'alpha one');
    const v2 = await k.save('default', 'beta two', { supersedes: v1.id });
    deleteEntry(home, v1.memoryId!);
    deleteEntry(home, v2.memoryId!);
    const reV1 = await reload(v1.id);
    expect(reV1.memoryId).toBeNull();
    expect(reV1.status).toBe('superseded');
    expect(reV1.supersededBy).toBe(v2.id);
    const reV2 = await reload(v2.id);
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
  {
    kind: 'incident',
    states: INCIDENT.states,
    expected: ['open', 'resolved', 'closed'],
    save: async (t, body) =>
      (
        await openIncident(objectsAt(home), {
          baseHalfLifeDays: loadConfig(home).defaultHalfLifeDays,
          tenantId: t,
          opts: { incidentText: body },
          by: { actor: 'cli', now: evalNow() },
        })
      ).id,
    list: async (t, s) =>
      ids(await listObjects(objectsAt(home), INCIDENT, t, s === undefined ? {} : { status: unchecked(s) })),
    found: async (t, id) => (await objectById(objectsAt(home), INCIDENT, t, id)) !== null,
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
