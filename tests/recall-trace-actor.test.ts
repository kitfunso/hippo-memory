// A recall trace keeps the id of the caller that made it, the subject the audit log keeps for that caller (docs/decisions/2026-12-21-recall-trace-actor.md).
// Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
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
import { v68 } from '../src/db/migrations/v68.js';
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

interface TraceRow {
  tenant_id: string;
  pipeline: string;
  actor: string | null;
  result_count: number;
}

let root: string;
let callers: CallerState;

function seed(id: string): void {
  const memory = createMemory('deploy rollout runs the blue green switch', {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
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

beforeEach(() => {
  for (const k of CLEARED_ENV) vi.stubEnv(k, '');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const made = makeStore('recall-trace-actor');
  root = made.root;
  const globalRoot = join(made.base, 'global');
  initTestStore(globalRoot);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  callers = createCallerState();
  seed('mem_trace_a');
});

type Recall = (who: string) => Promise<void>;

const viaApi: Recall = async (who) => {
  await retrieve(apiCtx(root, TENANT, { subject: who, role: 'member' }), { query: 'deploy rollout' });
};

const viaMcp: Recall = async (who) => {
  await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hippo_recall', arguments: { query: 'deploy rollout' } },
    },
    mcpContext({
      hippoRoot: root,
      tenantId: TENANT,
      actor: who,
      role: 'admin',
      hostAdmin: true,
      store: sqliteStore(root),
      config: loadConfig(root),
      infra: testInfra(),
      callers,
    }),
  );
};

// The CLI builds its own context, so its subject is always 'cli'.
const viaCli: Recall = async () => {
  await runInProcess(() =>
    handleRecall({ hippoRoot: root, tenantId: TENANT, args: ['deploy rollout'], flags: { json: true }, callers }),
  );
};

const viaContext =
  (q: string): Recall =>
  async (who) => {
    await contextGet(apiCtx(root, TENANT, { subject: who, role: 'member' }), { q, currentProject: '' });
  };

describe('each trace builder writes the caller subject into recall_traces.actor', () => {
  it.each([
    ['api', 'api_key:hk_9f2c', 'api', viaApi, 1],
    ['mcp', 'user:alice', 'mcp', viaMcp, 1],
    ['cli', 'cli', 'cli', viaCli, 1],
    ['context with results', 'user:bob', 'context', viaContext('deploy rollout'), 1],
    ['context with no match', 'api_key:hk_77d1', 'context', viaContext('zebra'), 0],
  ] as const)('%s', async (_name, subject, pipeline, recall, resultCount) => {
    await recall(subject);

    expect(traceRows()).toEqual([{ tenant_id: TENANT, pipeline, actor: subject, result_count: resultCount }]);
  });
});

function rewindToV67(db: DatabaseSyncLike): void {
  db.exec(`DROP INDEX ${INDEX}`);
  db.exec('ALTER TABLE recall_traces DROP COLUMN actor');
  const trace = db.prepare(
    "INSERT INTO recall_traces (ts, tenant_id, pipeline, query_hash, query_length, result_count) VALUES (?, ?, 'cli', 'abc', 3, 1)",
  );
  trace.run('2026-12-01T00:00:00.000Z', TENANT);
  trace.run('2026-12-02T00:00:00.000Z', 'other');
  db.prepare("UPDATE meta SET value = '67' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 67');
}

function actorColumns(db: DatabaseSyncLike): string[] {
  // SAFETY: table_info rows carry the column name in `name`.
  const cols = db.prepare('PRAGMA table_info(recall_traces)').all() as { name: string }[];
  return cols.map((c) => c.name).filter((n) => n === 'actor');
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

describe('migration v68', () => {
  it('moves a v67 store with trace rows to v68: old rows read null, and a rerun changes nothing', () => {
    const home = makeRoot('recall-trace-actor-v67');
    withDb(home, (db) => {
      rewindToV67(db);
      expect(actorColumns(db)).toEqual([]);
      expect(indexSql(db)).toBeUndefined();
    });

    const migrated = withDb(home, (db) => {
      expect(getSchemaVersion(db)).toBe(getCurrentSchemaVersion());
      expect(getSchemaVersion(db)).toBeGreaterThanOrEqual(68);
      expect(actorColumns(db)).toEqual(['actor']);
      expect(indexSql(db)).toContain('ON memories(tenant_id, superseded_by) WHERE superseded_by IS NOT NULL');
      expect(db.prepare('SELECT tenant_id, actor FROM recall_traces ORDER BY id').all()).toEqual([
        { tenant_id: TENANT, actor: null },
        { tenant_id: 'other', actor: null },
      ]);
      return schemaAndTraces(db);
    });

    const rerun = withDb(home, (db) => {
      v68.up(db);
      return schemaAndTraces(db);
    });
    expect(rerun).toEqual(migrated);
  });

  it('adds the superseded_by index to a v67 store that has no recall_traces table', () => {
    const home = makeRoot('recall-trace-actor-no-traces');
    withDb(home, (db) => {
      db.exec('DROP TABLE recall_trace_results');
      db.exec('DROP TABLE recall_traces');
      db.exec(`DROP INDEX ${INDEX}`);
      db.prepare("UPDATE meta SET value = '67' WHERE key = 'schema_version'").run();
      db.exec('PRAGMA user_version = 67');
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
    await sqliteStore(root).finishRecall({ goalLog: [], audit: [], trace: trace(TENANT) });

    expect(traceRows()).toEqual([{ tenant_id: TENANT, pipeline: 'api', actor: null, result_count: 1 }]);
  });

  it('keeps each tenant and actor on its own row when two tenants recall the same memory id', async () => {
    const store = sqliteStore(root);
    await store.finishRecall({ goalLog: [], audit: [], trace: trace('tenant-a', 'user:ann') });
    await store.finishRecall({ goalLog: [], audit: [], trace: trace('tenant-b', 'api_key:hk_b') });

    const rows = withDb(
      root,
      (db) =>
        // SAFETY: the SELECT names the four columns of the cast.
        db
          .prepare(
            `SELECT t.tenant_id AS trace_tenant, t.actor, r.tenant_id AS result_tenant, r.memory_id
               FROM recall_traces t JOIN recall_trace_results r ON r.trace_id = t.id ORDER BY t.id`,
          )
          .all() as { trace_tenant: string; actor: string; result_tenant: string; memory_id: string }[],
    );
    expect(rows).toEqual([
      { trace_tenant: 'tenant-a', actor: 'user:ann', result_tenant: 'tenant-a', memory_id: 'mem_trace_a' },
      { trace_tenant: 'tenant-b', actor: 'api_key:hk_b', result_tenant: 'tenant-b', memory_id: 'mem_trace_a' },
    ]);
  });
});
