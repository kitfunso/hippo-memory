// A recall trace keeps the id of the caller that made it, the subject the audit log keeps for that caller (docs/decisions/2026-12-21-recall-trace-actor.md).
// Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createMemory } from '../src/entry/memory.js';
import type { RecallTraceInput } from '../src/entry/store-kit.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../src/base/memory/strength.js';
import { contextGet, retrieve } from '../src/api/index.js';
import { createCallerState, type CallerState } from '../src/api/callers.js';
import {
  closeHippoDb,
  getCurrentSchemaVersion,
  getSchemaVersion,
  openHippoDb,
  type DatabaseSyncLike,
} from '../src/db/index.js';
import { v69 } from '../src/db/migrations/v69.js';
import { tableExists } from '../src/db/tables.js';
import { loadConfig } from '../src/host/config-file.js';
import { handleMcpRequest } from '../src/surface/mcp/server.js';
import { handleRecall } from '../src/surface/cli/recall.js';
import { CLEARED_ENV } from './_helpers/recall-golden-seed.js';
import { makeRoot, makeStore } from './_helpers/make-root.js';
import { initTestStore } from './_helpers/store-template.js';
import { mcpContext } from './_helpers/mcp-context.js';
import { runInProcess } from './_helpers/run-in-process.js';
import { sessionPerTest } from './_helpers/session-per-test.js';
import { testInfra } from './_helpers/infra.js';

const { writeEntry, sqliteStore, apiCtx } = sessionPerTest();

const TENANT = 'default';
const INDEX = 'idx_memories_superseded_by';
const QUERY = 'deploy rollout';
// Distinct texts, since identical ones fold into one result.
const MATCHING = [
  ['mem_trace_a', 'deploy rollout runs the blue green switch'],
  ['mem_trace_b', 'deploy rollout waits for the canary check before the switch'],
  ['mem_trace_c', 'deploy rollout ends with a smoke test of the new pods'],
] as const;

interface TraceRow {
  tenant_id: string;
  pipeline: string;
  actor: string | null;
  result_count: number;
}

let root: string;
let callers: CallerState;

function seed(id: string, content: string, tenantId = TENANT): void {
  const memory = createMemory(content, {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    tenantId,
  });
  writeEntry(root, { ...memory, id });
}

function withDb<T>(home: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function traceRows(): TraceRow[] {
  // SAFETY: the SELECT names the four columns of TraceRow.
  return withDb(
    root,
    (db) =>
      db.prepare('SELECT tenant_id, pipeline, actor, result_count FROM recall_traces ORDER BY id').all() as TraceRow[],
  );
}

interface TraceWithResults {
  id: number;
  tenant_id: string;
  actor: string | null;
  query_hash: string;
  query_length: number;
  results: { tenant_id: string; memory_id: string; score: number }[];
}

function tracesWithResults(): TraceWithResults[] {
  return withDb(root, (db) => {
    // SAFETY: each SELECT names the columns of its row type.
    const traces = db
      .prepare('SELECT id, tenant_id, actor, query_hash, query_length FROM recall_traces ORDER BY id')
      .all() as Omit<TraceWithResults, 'results'>[];
    const results = db.prepare(
      'SELECT tenant_id, memory_id, score FROM recall_trace_results WHERE trace_id = ? ORDER BY result_rank',
    );
    // SAFETY: the SELECT above names the three columns of a result row.
    return traces.map((t) => ({
      ...t,
      results: results.all(t.id) as TraceWithResults['results'],
    }));
  });
}

const fingerprint = (query: string): string => createHash('sha256').update(query).digest('hex').slice(0, 16);

beforeEach(() => {
  for (const k of CLEARED_ENV) vi.stubEnv(k, '');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const made = makeStore('recall-trace-actor');
  root = made.root;
  const globalRoot = join(made.base, 'global');
  initTestStore(globalRoot);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  callers = createCallerState();
  for (const [id, content] of MATCHING) seed(id, content);
});

/** What a pipeline's reply showed the caller; `scores` is null where the reply carries none. */
interface Returned {
  readonly query: string;
  readonly ids: string[];
  readonly scores: number[] | null;
}
interface At {
  readonly tenant?: string;
  readonly query?: string;
}
type Recall = (who: string, at?: At) => Promise<Returned>;

// The owner differs from the subject, so a trace that took the owner for the caller fails.
const asMember = (tenant: string, who: string) =>
  apiCtx(root, tenant, {
    subject: who,
    owner: `person:${who}`,
    role: 'member',
  });

const viaApi: Recall = async (who, { tenant = TENANT, query = QUERY } = {}) => {
  const { results } = await retrieve(asMember(tenant, who), { query });
  return {
    query,
    ids: results.map((r) => r.id),
    scores: results.map((r) => r.score),
  };
};

// The tool replies with text only, so the shown ids are the seeded texts found in it, in print order.
const viaMcp: Recall = async (who, { tenant = TENANT, query = QUERY } = {}) => {
  const reply = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hippo_recall', arguments: { query } },
    },
    mcpContext({
      hippoRoot: root,
      tenantId: tenant,
      actor: who,
      owner: `person:${who}`,
      role: 'admin',
      hostAdmin: true,
      store: sqliteStore(root),
      config: loadConfig(root),
      infra: testInfra(),
      callers,
    }),
  );
  // SAFETY: a hippo_recall reply holds one text block.
  const result = reply?.result as { content: { text: string }[] } | undefined;
  const text = result?.content[0]?.text ?? '';
  const ids = MATCHING.map(([id, content]) => ({
    id,
    at: text.indexOf(content),
  }))
    .filter((hit) => hit.at >= 0)
    .sort((x, y) => x.at - y.at)
    .map((hit) => hit.id);
  return { query, ids, scores: null };
};

// The CLI builds its own context, so its subject is always 'cli'.
const viaCli: Recall = async (_who, { tenant = TENANT, query = QUERY } = {}) => {
  // A person runs recall in the folder of the store, and that folder names the project.
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dirname(root));
  const { stdout } = await runInProcess(() =>
    handleRecall({
      hippoRoot: root,
      tenantId: tenant,
      args: [query],
      flags: { json: true },
      callers,
    }),
  ).finally(() => cwd.mockRestore());
  // SAFETY: --json prints one object with the shown results.
  const { results } = JSON.parse(stdout) as {
    results: { id: string; score: number }[];
  };
  return {
    query,
    ids: results.map((r) => r.id),
    scores: results.map((r) => r.score),
  };
};

const viaContext =
  (q: string): Recall =>
  async (who, { tenant = TENANT, query = q } = {}) => {
    const { entries } = await contextGet(asMember(tenant, who), {
      q: query,
      currentProject: '',
    });
    return {
      query,
      ids: entries.map((e) => e.entry.id),
      scores: entries.map((e) => e.score),
    };
  };

describe('each trace builder writes the caller subject into recall_traces.actor', () => {
  it.each([
    ['api', 'api_key:hk_9f2c', 'api', viaApi, MATCHING.length],
    ['mcp', 'user:alice', 'mcp', viaMcp, MATCHING.length],
    ['cli', 'cli', 'cli', viaCli, MATCHING.length],
    ['context with results', 'user:bob', 'context', viaContext(QUERY), MATCHING.length],
    ['context with no match', 'api_key:hk_77d1', 'context', viaContext('zebra'), 0],
  ] as const)('%s', async (_name, subject, pipeline, recall, resultCount) => {
    const returned = await recall(subject);

    expect(traceRows()).toEqual([
      {
        tenant_id: TENANT,
        pipeline,
        actor: subject,
        result_count: resultCount,
      },
    ]);
    // The trace keeps the query as a fingerprint and the shown list in print order with its scores.
    const [trace] = tracesWithResults();
    expect(trace?.query_hash).toBe(fingerprint(returned.query));
    expect(trace?.query_length).toBe(returned.query.length);
    expect(trace?.results.map((r) => r.memory_id)).toEqual(returned.ids);
    const scores = trace?.results.map((r) => r.score) ?? [];
    if (returned.scores) {
      expect(scores).toEqual(returned.scores);
    } else {
      expect(scores.every((score, i) => score > 0 && score <= (scores[i - 1] ?? Infinity))).toBe(true);
    }
  });
});

const BUILDERS = [
  ['api', viaApi],
  ['mcp', viaMcp],
  ['context', viaContext(QUERY)],
] as const;

describe.each([TENANT, 'tenant-b'])('two callers of tenant %s', (tenant) => {
  it.each(BUILDERS)('%s keeps each caller on its own trace and its own results', async (_name, recall) => {
    seed(`mem_ann_${tenant}`, 'quartz manifest signed by ann', tenant);
    seed(`mem_bob_${tenant}`, 'basalt manifest signed by bob', tenant);

    await recall('user:ann', { tenant, query: 'quartz' });
    await recall('user:bob', { tenant, query: 'basalt' });

    const traces = tracesWithResults();
    expect(new Set(traces.map((t) => t.id)).size).toBe(2);
    expect(traces.map((t) => [t.tenant_id, t.actor, t.results.map((r) => [r.tenant_id, r.memory_id])])).toEqual([
      [tenant, 'user:ann', [[tenant, `mem_ann_${tenant}`]]],
      [tenant, 'user:bob', [[tenant, `mem_bob_${tenant}`]]],
    ]);
  });
});

function rewindToV68(db: DatabaseSyncLike): void {
  db.exec(`DROP INDEX ${INDEX}`);
  db.exec('ALTER TABLE recall_traces DROP COLUMN actor');
  const trace = db.prepare(
    "INSERT INTO recall_traces (ts, tenant_id, pipeline, query_hash, query_length, result_count) VALUES (?, ?, 'cli', 'abc', 3, 1)",
  );
  trace.run('2026-12-01T00:00:00.000Z', TENANT);
  trace.run('2026-12-02T00:00:00.000Z', 'other');
  db.prepare("UPDATE meta SET value = '68' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 68');
}

function actorColumns(db: DatabaseSyncLike): string[] {
  // SAFETY: table_info rows carry the column name in `name`.
  const cols = db.prepare('PRAGMA table_info(recall_traces)').all() as {
    name: string;
  }[];
  return cols.map((c) => c.name).filter((n) => n === 'actor');
}

// A TEXT column keeps a subject such as 000123 as written; an INTEGER one would store 123.
function actorDeclaration(db: DatabaseSyncLike): { type: string; notnull: number } | undefined {
  // SAFETY: table_info rows carry the declared type in `type` and the NOT NULL flag in `notnull`.
  const cols = db.prepare('PRAGMA table_info(recall_traces)').all() as {
    name: string;
    type: string;
    notnull: number;
  }[];
  const col = cols.find((c) => c.name === 'actor');
  return col && { type: col.type, notnull: col.notnull };
}

function indexSql(db: DatabaseSyncLike): string | undefined {
  // SAFETY: the SELECT names one TEXT column, sql.
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX) as
    | { sql: string }
    | undefined;
  return row?.sql.replace(/\s+/g, ' ');
}

interface SchemaAndTraces {
  schema: { type: string; name: string; sql: string | null }[];
  traces: { id: number; tenant_id: string; actor: string | null }[];
}

function schemaAndTraces(db: DatabaseSyncLike): SchemaAndTraces {
  // SAFETY: each SELECT names the columns of its row type above.
  return {
    schema: db
      .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
      .all() as SchemaAndTraces['schema'],
    traces: db.prepare('SELECT id, tenant_id, actor FROM recall_traces ORDER BY id').all() as SchemaAndTraces['traces'],
  };
}

describe('migration v69', () => {
  it('moves a v68 store with trace rows to v69: old rows read null, and a rerun changes nothing', () => {
    const home = makeRoot('recall-trace-actor-v68');
    withDb(home, (db) => {
      rewindToV68(db);
      expect(actorColumns(db)).toEqual([]);
      expect(indexSql(db)).toBeUndefined();
    });

    const migrated = withDb(home, (db) => {
      expect(getSchemaVersion(db)).toBe(getCurrentSchemaVersion());
      expect(getSchemaVersion(db)).toBeGreaterThanOrEqual(69);
      expect(actorColumns(db)).toEqual(['actor']);
      expect(actorDeclaration(db)).toEqual({ type: 'TEXT', notnull: 0 });
      expect(indexSql(db)).toContain('ON memories(tenant_id, superseded_by) WHERE superseded_by IS NOT NULL');
      expect(db.prepare('SELECT tenant_id, actor FROM recall_traces ORDER BY id').all()).toEqual([
        { tenant_id: TENANT, actor: null },
        { tenant_id: 'other', actor: null },
      ]);
      // A trace written after the upgrade, by a subject that looks like a number; the rerun below must leave it as is.
      db.prepare(
        "INSERT INTO recall_traces (ts, tenant_id, pipeline, query_hash, query_length, result_count, actor) VALUES (?, ?, 'api', 'abc', 3, 1, ?)",
      ).run('2026-12-03T00:00:00.000Z', TENANT, '000123');
      return schemaAndTraces(db);
    });

    const rerun = withDb(home, (db) => {
      v69.up(db);
      return schemaAndTraces(db);
    });
    expect(rerun).toEqual(migrated);
    expect(rerun.traces.map((t) => t.actor)).toEqual([null, null, '000123']);
  });

  it('adds the superseded_by index to a v68 store that has no recall_traces table', () => {
    const home = makeRoot('recall-trace-actor-no-traces');
    withDb(home, (db) => {
      db.exec('DROP TABLE recall_trace_results');
      db.exec('DROP TABLE recall_traces');
      db.exec(`DROP INDEX ${INDEX}`);
      db.prepare("UPDATE meta SET value = '68' WHERE key = 'schema_version'").run();
      db.exec('PRAGMA user_version = 68');
    });

    withDb(home, (db) => {
      expect(getSchemaVersion(db)).toBe(getCurrentSchemaVersion());
      expect(indexSql(db)).toContain('ON memories(tenant_id, superseded_by) WHERE superseded_by IS NOT NULL');
      expect(tableExists(db, 'recall_traces')).toBe(false);
    });
  });

  it('gives a fresh store the actor column and the superseded_by index', () => {
    withDb(makeRoot('recall-trace-actor-fresh'), (db) => {
      expect(actorColumns(db)).toEqual(['actor']);
      expect(actorDeclaration(db)).toEqual({ type: 'TEXT', notnull: 0 });
      expect(indexSql(db)).toContain('ON memories(tenant_id, superseded_by) WHERE superseded_by IS NOT NULL');
    });
  });
});

describe('RecallTraceInput.actor', () => {
  const trace = (tenantId: string, actor?: string): RecallTraceInput => {
    const input: RecallTraceInput = {
      tenantId,
      pipeline: 'api',
      query: 'deploy rollout',
      results: [{ memoryId: 'mem_trace_a', score: 1 }],
    };
    if (actor !== undefined) input.actor = actor;
    return input;
  };

  it('writes a row with actor null when an integrator sends none', async () => {
    await sqliteStore(root).finishRecall({
      goalLog: [],
      audit: [],
      trace: trace(TENANT),
    });

    expect(traceRows()).toEqual([{ tenant_id: TENANT, pipeline: 'api', actor: null, result_count: 1 }]);
  });

  it('keeps a subject that looks like a number as written', async () => {
    await sqliteStore(root).finishRecall({
      goalLog: [],
      audit: [],
      trace: trace(TENANT, '000123'),
    });

    expect(traceRows()).toEqual([{ tenant_id: TENANT, pipeline: 'api', actor: '000123', result_count: 1 }]);
  });

  it('keeps each tenant and actor on its own row when two tenants recall the same memory id', async () => {
    const store = sqliteStore(root);
    await store.finishRecall({
      goalLog: [],
      audit: [],
      trace: trace('tenant-a', 'user:ann'),
    });
    await store.finishRecall({
      goalLog: [],
      audit: [],
      trace: trace('tenant-b', 'api_key:hk_b'),
    });

    const rows = withDb(
      root,
      (db) =>
        // SAFETY: the SELECT names the four columns of the cast.
        db
          .prepare(
            `SELECT t.tenant_id AS trace_tenant, t.actor, r.tenant_id AS result_tenant, r.memory_id
               FROM recall_traces t JOIN recall_trace_results r ON r.trace_id = t.id ORDER BY t.id`,
          )
          .all() as {
          trace_tenant: string;
          actor: string;
          result_tenant: string;
          memory_id: string;
        }[],
    );
    expect(rows).toEqual([
      {
        trace_tenant: 'tenant-a',
        actor: 'user:ann',
        result_tenant: 'tenant-a',
        memory_id: 'mem_trace_a',
      },
      {
        trace_tenant: 'tenant-b',
        actor: 'api_key:hk_b',
        result_tenant: 'tenant-b',
        memory_id: 'mem_trace_a',
      },
    ]);
  });
});
