// Calls, expected rows and hooks the objects-conformance tests share; useObjectsConformance seeds the two-tenant store.
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { objectMirror } from '../../src/domain/objects/lifecycle.js';
import { auditHighId } from './root-forms.js';
import type {
  BriefReceipt,
  Incident,
  ObjectByKind,
  ObjectKind,
  ObjectRefusal,
} from '../../src/base/records/object-types.js';
import type { IncidentOpen, IncidentOpenRefusal, ObjectListQuery, SaveRefusal } from '../../src/base/ports/store.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type SideResult,
  type TwoTenantFixture,
} from './store-conformance.js';
import { loadConfig } from '../../src/host/config-file.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import type { AuditOp } from '../../src/base/records/audit-ops.js';
import { ALL_TENANTS, type TenantId } from '../../src/base/util/tenant.js';

const NOW = '2026-03-01T12:00:00.000Z';
const T1 = '2026-03-01T12:00:01.000Z';
const T2 = '2026-03-01T12:00:02.000Z';
const T3 = '2026-03-01T12:00:03.000Z';
const T4 = '2026-03-01T12:00:04.000Z';
export const T5 = '2026-03-01T12:00:05.000Z';
const ACTOR = 'api_key:caller';

type Metadata = AuditEvent['metadata'];

/** The mirror as a caller can tell it apart: its row, tenant and what recall matches on. */
interface MirrorView {
  readonly id: string;
  readonly tenantId: string;
  readonly content: string;
  readonly tags: readonly string[];
}

type AnyObject = ObjectByKind[ObjectKind];
type Value =
  | AnyObject
  | AnyObject[]
  | number[]
  | ObjectRefusal
  | SaveRefusal
  | IncidentOpenRefusal
  | MirrorView[]
  | BriefReceipt[]
  | string[]
  | null;
type Call = GroupCall<'objects', Value>;
type Side = SideResult<Value>;

let fixture: TwoTenantFixture;
let baseline: Side;
let nextAuditId: number;

export async function conforms(calls: readonly Call[]): Promise<Side> {
  return runOnFixture(fixture, 'objects', calls);
}
const close =
  <K extends ObjectKind>(
    kind: K,
    id: number,
    at: string,
    from: readonly ObjectByKind[K]['status'][],
    tenantId = TENANT_A,
  ): Call =>
  (g) => {
    vi.setSystemTime(new Date(at));
    return g.closeObject(tenantId, kind, id, { from, actor: ACTOR, at });
  };
export const ids =
  <K extends ObjectKind>(kind: K, query: ObjectListQuery<K>, tenantId = TENANT_A): Call =>
  async (g) =>
    (await g.listObjects(tenantId, kind, query)).map((o) => o.id);
export const mirrorViews =
  (mirrorIds: readonly string[], tenantId: TenantId = ALL_TENANTS): Call =>
  async (_g, store) =>
    (await store.entriesByIds(mirrorIds, tenantId)).map((e) => ({
      id: e.id,
      tenantId: e.tenantId,
      content: e.content,
      tags: e.tags,
    }));

/** The rows a run added, each under the next audit id in turn. */
export function added(side: Side): AuditEvent[] {
  return side.audit.slice(baseline.audit.length);
}

function auditRow(
  nth: number,
  ts: string,
  op: AuditOp,
  targetId: string,
  metadata: Metadata,
  tenantId = TENANT_A,
): AuditEvent {
  return { id: nextAuditId + nth, ts, tenantId, actor: ACTOR, op, targetId, metadata };
}

/** One incident to open, built once per call list so every call is handed the same mirror id. */
interface Opening {
  readonly n: number;
  readonly tenantId: string;
  readonly open: IncidentOpen;
}

interface OpeningOptions {
  readonly at?: string;
  readonly tenantId?: string;
  readonly context?: string;
  readonly links?: readonly string[];
}

export function opening(n: number, opts: OpeningOptions = {}): Opening {
  const { at = T1, tenantId = TENANT_A } = opts;
  const mirror = objectMirror({
    baseHalfLifeDays: loadConfig(fixture.dir).defaultHalfLifeDays,
    tenantId,
    source: 'incident',
    text: {
      content: `incident ${n}`,
      tags: ['conformance'],
    },
    now: new Date(),
  });
  return {
    n,
    tenantId,
    open: {
      mirror,
      fields: { incidentText: `incident ${n}`, context: opts.context, linkedMemoryIds: opts.links ?? [] },
      actor: ACTOR,
      at,
    },
  };
}
export const mirrorIdOf = (o: Opening): string => o.open.mirror.id;

export const openIncident =
  (o: Opening): Call =>
  (g) => {
    vi.setSystemTime(new Date(o.open.at));
    return g.saveObject(o.tenantId, 'incident', o.open);
  };
const resolve =
  (id: number, at: string, text: string, tenantId = TENANT_A): Call =>
  (g) => {
    vi.setSystemTime(new Date(at));
    return g.closeObject(tenantId, 'incident', id, { text, actor: ACTOR, at });
  };

/** The row an open made, as it reads after the writes `state` names. */
export function incidentOf(id: number, o: Opening, state: Partial<Incident> = {}): Incident {
  const { incidentText, context, linkedMemoryIds } = o.open.fields;
  return {
    id,
    memoryId: mirrorIdOf(o),
    tenantId: o.tenantId,
    incidentText,
    context: context ?? null,
    status: 'open',
    resolutionText: null,
    resolvedAt: null,
    closedAt: null,
    linkedMemoryIds: [...linkedMemoryIds],
    createdAt: o.open.at,
    ...state,
  };
}

/** The two rows one open appends, the open row first. */
export function opened(nth: number, id: number, o: Opening): AuditEvent[] {
  const { context, linkedMemoryIds } = o.open.fields;
  const metadata = {
    incident_id: id,
    has_context: context !== undefined && context !== '',
    linked_memory_count: linkedMemoryIds.length,
  };
  return [
    auditRow(nth, o.open.at, 'incident_open', String(id), metadata, o.tenantId),
    auditRow(nth + 1, o.open.at, 'remember', mirrorIdOf(o), { kind: 'distilled', scope: null }, o.tenantId),
  ];
}

const CLOSABLE = ['open', 'resolved'] as const;

/** Incident ids 1 to 6, id 4 in the other tenant: two instants each shared by two of the tenant's rows, then 2 resolved and 1 closed. */
export function seededIncidents() {
  const openings = [
    opening(1, { context: 'eu-west' }),
    opening(2),
    opening(3, { at: T2 }),
    opening(4, { at: T2, tenantId: TENANT_B }),
    opening(5, { at: T2 }),
    opening(6, { at: T3 }),
  ];
  return {
    openings,
    calls: [...openings.map(openIncident), resolve(2, T4, 'drained the queue'), close('incident', 1, T4, CLOSABLE)],
  };
}
export const SEED_CALLS = 8;
export const SEED_AUDIT_ROWS = 14;

export function useObjectsConformance() {
  beforeAll(async () => {
    fixture = seedTwoTenants();
    nextAuditId = auditHighId(fixture.dir) + 1;
    baseline = await conforms([]);
  });

  afterAll(() => {
    rmSync(fixture.dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });
}
