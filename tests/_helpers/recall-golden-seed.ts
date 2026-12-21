// The recall golden seed: one local store, one wide store and one global store, copied fresh for each test,
// so the surface goldens, the port-only parity test and the sqliteStore tests replay the same rows.
import { vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { savePrediction } from './save-prediction.js';
import {
  pushGoal,
  closePrediction,
  writeEntry,
  writeEntriesTogether,
  appendSessionEvent,
  saveActiveTaskSnapshot,
  saveSessionHandoff,
} from './root-forms.js';
import { initTestStore } from './store-template.js';
import { copyTree } from './copy-tree.js';

export const FAKE_NOW = '2026-02-01T00:00:00.000Z';
export const SESSION = 'golden-session';
export const TENANT = 'default';
export const CLEARED_ENV = [
  'HIPPO_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'HIPPO_TENANT',
  'HIPPO_ANCHORING',
  'HIPPO_AVAILABILITY',
  'HIPPO_AUTODEBIAS',
  'HIPPO_SCOPE',
  'GSTACK_SKILL',
  'OPENCLAW_SKILL',
  'HIPPO_REQUIRE_SESSION_SCOPED_FRESH_TAIL',
  'HIPPO_API_KEY',
  'HIPPO_ABLATE_RECALL_BOOST',
];

function seeded(
  content: string,
  id: string,
  created: string,
  extra: Partial<MemoryEntry> = {},
  opts: Partial<Parameters<typeof createMemory>[1]> = {},
): MemoryEntry {
  // createMemory decays strength over the real milliseconds it runs, so a fixed value keeps snapshots stable.
  return {
    ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, ...opts }),
    id,
    created,
    lastRetrieved: created,
    validFrom: created,
    strength: 1,
    ...extra,
  };
}

/** Seeds the local store and returns the id of its active goal. */
async function seedLocal(root: string): Promise<string> {
  initTestStore(root);
  const rows: MemoryEntry[] = [
    seeded(
      'deploy pipeline uses blue green rollout for the api',
      'mem_p_plain',
      '2026-01-20T00:00:00.000Z',
      {},
      { tags: ['deploy'] },
    ),
    seeded(
      'deploy freeze applies to the billing service on fridays',
      'mem_p_pinned',
      '2026-01-05T00:00:00.000Z',
      {},
      { pinned: true, tags: ['deploy'] },
    ),
    seeded(
      'deploy checklist for team alpha runs smoke tests first',
      'mem_p_scoped',
      '2026-01-18T00:00:00.000Z',
      {},
      { scope: 'team-alpha' },
    ),
    seeded(
      'private deploy token rotation lives in slack',
      'mem_p_private',
      '2026-01-19T00:00:00.000Z',
      {},
      { scope: 'slack:private:C1' },
    ),
    seeded('deploy target was the old staging cluster', 'mem_p_old', '2026-01-02T00:00:00.000Z', {
      supersededBy: 'mem_p_new',
    }),
    seeded('deploy target is the new staging cluster in eu west', 'mem_p_new', '2026-01-25T00:00:00.000Z'),
    seeded(
      'deploy goal work: migrate the rollout scripts to the new runner',
      'mem_p_goal',
      '2026-01-15T00:00:00.000Z',
      { retrievalCount: 3 },
      { tags: ['goal-alpha'] },
    ),
    seeded(
      'deploy trace: ran the canary and promoted it',
      'mem_p_trace',
      '2026-01-22T00:00:00.000Z',
      {},
      { layer: Layer.Trace, traceOutcome: 'success' },
    ),
    seeded('unrelated note about lunch options near the office', 'mem_p_noise', '2026-01-21T00:00:00.000Z'),
  ];
  for (let i = 0; i < 6; i++) {
    rows.push(seeded(`deploy log line ${i} for the nightly batch`, `mem_p_fill${i}`, `2026-01-1${i}T00:00:00.000Z`));
  }
  for (const row of rows) writeEntry(root, row);
  return (await pushGoal(root, { sessionId: SESSION, tenantId: TENANT, goalName: 'goal-alpha' })).id;
}

function seedWide(root: string): void {
  initTestStore(root);
  writeEntriesTogether(
    root,
    Array.from({ length: 230 }, (_, i) =>
      seeded(`deploy step ${i} of the wide rollout`, `mem_w_${String(i).padStart(3, '0')}`, '2026-01-10T00:00:00.000Z'),
    ),
  );
}

function seedGlobal(root: string): void {
  initTestStore(root);
  writeEntry(
    root,
    seeded('deploy notes from the global store about rollbacks', 'mem_p_global', '2026-01-12T00:00:00.000Z'),
  );
}

/** The rows the golden seed lacks: a level-2 summary over two deploy rows, a café row, a session raw row, continuity and a closed prediction. */
export async function seedPortBranches(root: string): Promise<void> {
  const summary = seeded(
    'rollout summary for the nightly batch move',
    'mem_x_summary',
    '2026-01-08T00:00:00.000Z',
    { dagLevel: 2 },
    { layer: Layer.Semantic, tags: ['dag-summary'] },
  );
  const rows = [
    summary,
    seeded('deploy batch child one moved the cron', 'mem_x_child1', '2026-01-03T00:00:00.000Z', {
      dagLevel: 1,
      dagParentId: summary.id,
    }),
    seeded('deploy batch child two moved the queue', 'mem_x_child2', '2026-01-04T00:00:00.000Z', {
      dagLevel: 1,
      dagParentId: summary.id,
    }),
    seeded('café opening hours for the team lunch', 'mem_x_cafe', '2026-01-06T00:00:00.000Z'),
    seeded('raw capture of the deploy window from the golden session', 'mem_x_raw', '2026-01-24T00:00:00.000Z', {
      kind: 'raw',
      sourceSessionId: SESSION,
    }),
  ];
  for (const row of rows) writeEntry(root, row);
  saveActiveTaskSnapshot(root, TENANT, {
    task: 'ship the eu cluster',
    summary: 'cutover planned',
    nextStep: 'run the canary',
    sessionId: SESSION,
  });
  saveSessionHandoff(root, TENANT, {
    version: 1,
    sessionId: SESSION,
    summary: 'handoff after the canary',
    nextAction: 'promote it',
  });
  await appendSessionEvent(root, TENANT, { sessionId: SESSION, eventType: 'note', content: 'canary passed' });
  const prediction = await savePrediction(root, TENANT, {
    classTag: 'deploy-duration',
    claimText: 'rollout duration estimate for the eu cluster',
    estimateValue: 3,
  });
  await closePrediction(root, TENANT, prediction.id, { closureState: 'closed', actualValue: 5 });
}

/** writeEntry stamps updated_at from SQLite's real clock and recall breaks bm25 ties on it, so one stamp keeps the order fixed. */
function pinUpdatedAt(root: string): void {
  const db = openHippoDb(root);
  try {
    db.prepare('UPDATE memories SET updated_at = ?').run('2026-02-01 00:00:00');
  } finally {
    closeHippoDb(db);
  }
}

export interface Templates {
  dir: string;
  goalId: string;
}

/** Seeds the three template stores once per file; `extendLocal` adds rows to the local store before the stamps are pinned. */
export async function seedTemplates(extendLocal?: (root: string) => void | Promise<void>): Promise<Templates> {
  // Rows made by createMemory (the prediction mirror) take evalNow, so a real-clock seed drifts against recall at FAKE_NOW.
  const prior = process.env.HIPPO_FAKE_NOW;
  process.env.HIPPO_FAKE_NOW = FAKE_NOW;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hippo-parity-template-'));
    const goalId = await seedLocal(join(dir, 'local'));
    await extendLocal?.(join(dir, 'local'));
    seedWide(join(dir, 'wide'));
    seedGlobal(join(dir, 'global'));
    for (const kind of ['local', 'wide', 'global']) pinUpdatedAt(join(dir, kind));
    return { dir, goalId };
  } finally {
    if (prior === undefined) delete process.env.HIPPO_FAKE_NOW;
    else process.env.HIPPO_FAKE_NOW = prior;
  }
}

export interface Store {
  home: string;
  root: string;
  globalRoot: string;
  goalId: string;
}

/** A fresh copy of a template store plus the global store, with HIPPO_HOME pointed at that global store. */
export function freshStore(templates: Templates, kind: 'local' | 'wide'): Store {
  const home = mkdtempSync(join(tmpdir(), 'hippo-parity-'));
  const root = join(home, 'store');
  const globalRoot = join(home, 'global');
  copyTree(join(templates.dir, kind), root);
  copyTree(join(templates.dir, 'global'), globalRoot);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  return { home, root, globalRoot, goalId: templates.goalId };
}

export function normalize<T>(value: T, s: Store): T {
  const text = JSON.stringify(value)
    .split(JSON.stringify(s.home).slice(1, -1))
    .join('<home>')
    .split(s.home.replace(/\\/g, '/'))
    .join('<home>')
    .split(s.goalId)
    .join('<goal>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<ts>');
  // SAFETY: text is the JSON of a T with only string contents rewritten, so it parses back to the same shape.
  return JSON.parse(text) as T;
}

/** Every row one recall writes: audit, goal log, stats, traces, token ledger and retrieval counters. */
export function rowsOf(root: string) {
  const db = openHippoDb(root);
  try {
    const q = (sql: string): unknown[] => db.prepare(sql).all();
    return {
      audit: q(
        "SELECT ts, tenant_id, actor, op, target_id, metadata_json FROM audit_log WHERE op LIKE 'recall%' ORDER BY id",
      ),
      goalRecallLog: q('SELECT goal_id, memory_id, session_id, score FROM goal_recall_log ORDER BY memory_id'),
      stats: q("SELECT key, value FROM meta WHERE key LIKE 'total_%' ORDER BY key"),
      traces: q(
        'SELECT id, tenant_id, session_id, actor, pipeline, result_count, explain_mode FROM recall_traces ORDER BY id',
      ),
      traceResults: q(
        'SELECT trace_id, memory_id, result_rank, score FROM recall_trace_results ORDER BY trace_id, result_rank',
      ),
      ledger: q('SELECT tenant_id, session_id, surface, event, items, tokens FROM token_ledger ORDER BY id'),
      retrieved: q('SELECT id, retrieval_count, strength FROM memories WHERE retrieval_count > 0 ORDER BY id'),
    };
  } finally {
    closeHippoDb(db);
  }
}
