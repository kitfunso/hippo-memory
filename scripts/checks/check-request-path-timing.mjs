#!/usr/bin/env node
// Request-path work at 10,000 memories per store: contextGet, session assemble, the MCP tools that read whole stores, the HTTP recall and the dashboard.
// Fails when a request runs more statements, reads more rows or opens more stores than its ceiling; the time is printed and fails nothing. Run after `npm run build`:
//   node scripts/checks/check-request-path-timing.mjs [--memories 10000]
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const flag = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const MEMORIES = flag('--memories', 10000);
const RUNS = 3;
// The work ceilings below were set at this size, about 1.3 times what each request does; twice the work fails every one.
const CEILING_MEMORIES = 10000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-request-timing-'));
const localRoot = path.join(tmp, 'proj', '.hippo');
const globalRoot = path.join(tmp, 'global');
process.env.HIPPO_HOME = globalRoot;
// Outside git, so hippo_context's auto query is empty and the timing measures the store, not git.
process.chdir(tmp);

// Windows dynamic import() needs a file:// URL, not a raw drive path.
const load = (rel) => import(pathToFileURL(path.join(REPO, 'dist', rel)).href);
const { createMemory } = await load('entry/memory.js');
const { initStore } = await load('entry/testing.js');
const { writeEntryDbOnly } = await load('store/sqlite/entries/entry-writes.js');
const { countAmbientInFolder: loadAmbientTallies } = await load('store/sqlite/fixtures.js');
const { openHippoDb, closeHippoDb } = await load('db/index.js');
const { createApiKey } = await load('store/sqlite/keys/auth.js');
const { contextGet, assemble, adminActor } = await load('api/index.js');
const { contextReach } = await load('api/types.js');
const { loadConfig } = await load('host/config-file.js');
const { rootInfra } = await load('infra/ports.js');
const { createHost } = await load('host/host.js');
const { hippoHomeDir } = await load('host/agent-homes.js');
const { createSqliteExecutor } = await load('store/sqlite/runtime/executor.js');
const { handleMcpRequest } = await load('surface/mcp/server.js');
const { bindMcpTools } = await load('surface/mcp/request.js');
const { inSqliteSession, runSqliteRequest, sqliteReach, sqliteStore } = await load('store/sqlite/index.js');
const { workerSqliteStore } = await load('store/sqlite/runtime/worker-store.js');
const { serve } = await load('server.js');
const { readLocalKey } = await load('surface/server/local-key.js');
const { serveDashboard } = await load('surface/server/dashboard-listener.js');

const { DatabaseSync, StatementSync } = createRequire(import.meta.url)('node:sqlite');

// Every connection open sets its lock wait first, so this counts store opens.
const STORE_OPEN = /^PRAGMA busy_timeout = [1-9]/;

function* countEach(rows, work) {
  for (const row of rows) {
    work.rows += 1;
    yield row;
  }
}

/** Statements `run` executes, rows they hand to JavaScript and stores it opens: the same on every runner, where the wall clock is not. */
async function countWork(run) {
  const work = { statements: 0, rows: 0, opens: 0 };
  const exec = DatabaseSync.prototype.exec;
  const originals = ['run', 'get', 'all', 'iterate'].map((name) => [name, StatementSync.prototype[name]]);
  DatabaseSync.prototype.exec = function (sql) {
    work.statements += 1;
    if (STORE_OPEN.test(sql)) work.opens += 1;
    return exec.call(this, sql);
  };
  for (const [name, original] of originals) {
    StatementSync.prototype[name] = function (...params) {
      work.statements += 1;
      const out = original.apply(this, params);
      if (name === 'get' && out !== undefined) work.rows += 1;
      if (name === 'all') work.rows += out.length;
      return name === 'iterate' ? countEach(out, work) : out;
    };
  }
  try {
    await run();
  } finally {
    DatabaseSync.prototype.exec = exec;
    for (const [name, original] of originals) StatementSync.prototype[name] = original;
  }
  return work;
}

const WORDS =
  'cache index query build deploy test lint merge rebase docker kafka redis postgres auth token schema migration release hook retry queue worker cron backup restore metric alert trace log shard'.split(
    ' ',
  );
const DAY_MS = 86400000;

// One transaction on one handle: writeEntry's per-row commit and markdown mirror would make seeding the slow part.
const wordAt = (i, k) => WORDS[(i * 7 + k * 13) % WORDS.length];
const noteText = (i) =>
  `note ${i}: the ${wordAt(i, 1)} ${wordAt(i, 2)} path needs ${wordAt(i, 3)} before ${wordAt(i, 4)}, step ${i % 97}`;
const unit = (n) => (Math.imul(n, 2654435761) >>> 0) / 4294967296;
const replayWord = (k) => `${WORDS[k % WORDS.length]}${WORDS[Math.floor(k / WORDS.length)]}`;
const replayText = (salt) => (i) =>
  Array.from({ length: 8 + Math.floor(unit(salt + i * 64 + 63) * 23) }, (_, j) =>
    replayWord(Math.floor(unit(salt + i * 64 + j) ** 3 * 300)),
  ).join(' ');

function seed(root, sourceOf, { ownerOf = () => ({}), textOf = noteText } = {}) {
  initStore(root);
  const db = openHippoDb(root);
  const started = Date.now();
  db.exec('BEGIN');
  try {
    for (let i = 0; i < MEMORIES; i++) {
      const entry = createMemory(textOf(i), {
        tags: i % 50 === 0 ? ['error'] : [wordAt(i, 5)],
        pinned: i % 500 === 0,
        source: sourceOf(i),
        tenantId: 'default',
        baseHalfLifeDays: 30,
        ...ownerOf(i),
      });
      const created = new Date(started - (i % 365) * DAY_MS - i * 1000).toISOString();
      writeEntryDbOnly(db, { ...entry, created, lastRetrieved: created, originProject: 'proj' });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    closeHippoDb(db);
  }
}

// One long session of raw rows, a tenth of them private: assemble reads its keys, then only the rows the budget keeps.
const SESSION_ROWS = 3000;
function seedSession(root) {
  initStore(root);
  const db = openHippoDb(root);
  const started = Date.now();
  db.exec('BEGIN');
  try {
    for (let i = 0; i < SESSION_ROWS; i++) {
      const entry = createMemory(
        `turn ${i}: the ${WORDS[i % WORDS.length]} step needs ${WORDS[(i * 7) % WORDS.length]} first`,
        {
          kind: 'raw',
          sourceSessionId: 'timing-session',
          scope: i % 10 === 0 ? 'slack:private:CTIMING' : null,
          tenantId: 'default',
          baseHalfLifeDays: 30,
        },
      );
      writeEntryDbOnly(db, { ...entry, created: new Date(started - (SESSION_ROWS - i) * 1000).toISOString() });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    closeHippoDb(db);
  }
}

seed(localRoot, () => 'cli');
seed(globalRoot, (i) => `shared:proj${i % 12}:seed`);
const BOB_PRIVATE = { scope: 'team:bob:private:notes' };
const replayRoots = {
  one: path.join(tmp, 'replay', '.hippo'),
  global: path.join(tmp, 'replay-global'),
  mixed: path.join(tmp, 'replay-mixed', '.hippo'),
  sparse: path.join(tmp, 'replay-sparse', '.hippo'),
};
const mixedOwner = (i) =>
  i % 10 < 3 ? { tenantId: 'acme' } : i % 10 < 6 ? BOB_PRIVATE : i % 10 === 6 ? { scope: 'proj-a' } : {};
seed(replayRoots.one, () => 'cli', { textOf: replayText(0) });
seed(replayRoots.global, () => 'cli', { textOf: replayText(1 << 20) });
seed(replayRoots.mixed, () => 'cli', { textOf: replayText(2 << 20), ownerOf: mixedOwner });
seed(replayRoots.sparse, () => 'cli', {
  textOf: replayText(3 << 20),
  ownerOf: (i) => (i % 20 === 0 ? {} : BOB_PRIVATE),
});
// serve() refuses a second server on one root, and the copy is taken while no connection holds the store.
const sessionRoot = path.join(tmp, 'session', '.hippo');
seedSession(sessionRoot);
const copyRoot = path.join(tmp, 'copy', '.hippo');
fs.cpSync(localRoot, copyRoot, { recursive: true });

const localStore = sqliteStore(localRoot, { globalRoot });
const config = loadConfig(localRoot);
// The script is its own composition root, so it hands the api the real ports as the CLI does.
const infra = rootInfra(() => createHost(hippoHomeDir()))();
const ctx = {
  hippoRoot: localRoot,
  tenantId: 'default',
  actor: adminActor('ci:timing'),
  store: localStore,
  config,
  infra,
};
const mcpCtx = {
  hippoRoot: localRoot,
  tenantId: 'default',
  actor: 'ci:timing',
  role: 'admin',
  hostAdmin: true,
  store: localStore,
  config,
  infra,
  // The host binds its tools once on the store it serves; each call runs on the request's view.
  tools: bindMcpTools(localStore),
};
// A root builds a request's store, and each global store its reach opens, on the request's session.
const onSession = (session, at = { root: localRoot, store: localStore }) => {
  const store = inSqliteSession(at.store, session);
  const home = hippoHomeDir();
  const openGlobal = (root) => sqliteStore(root, { session, globalRoot: home });
  const host = createHost(home);
  return { store, reach: contextReach(sqliteReach({ hippoRoot: at.root, store, openGlobal, host }), loadConfig) };
};

// A transport runs each tool call on its host's session (the server per request, stdio per frame).
const tool =
  (name, args = {}) =>
  async () => {
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const res = await runSqliteRequest(
      (session) =>
        handleMcpRequest(call, {
          ...mcpCtx,
          ...onSession(session),
          storeFor: (own) => inSqliteSession(own, session),
        }),
      'server',
    );
    if (res?.error || res?.result?.isError) throw new Error(`${name} failed: ${JSON.stringify(res)}`);
  };

// As the CLI and the prompt hook run it: one session, so each store opens and is set up once.
const inHook = (run) => () => runSqliteRequest((session) => run({ ...ctx, ...onSession(session) }), 'hook');

const PROMPTS = Array.from(
  { length: 10 },
  (_, i) => `why does ${replayWord(i * 3)} need ${replayWord(i * 3 + 1)} and ${replayWord(i * 5 + 2)}`,
);
const replayStores = {
  one: sqliteStore(replayRoots.one, { globalRoot }),
  mixed: sqliteStore(replayRoots.mixed, { globalRoot }),
  sparse: sqliteStore(replayRoots.sparse, { globalRoot }),
};
const promptHookAt = (root, store) => async () => {
  const at = { ...ctx, hippoRoot: root, config: loadConfig(root) };
  for (const prompt of PROMPTS) {
    await runSqliteRequest(
      (session) =>
        contextGet(
          { ...at, ...onSession(session, { root, store }) },
          { pinnedOnly: true, prompt, currentProject: 'proj' },
        ),
      'hook',
    );
  }
};

const sessionStore = sqliteStore(sessionRoot, { globalRoot });
const assembleSession = () =>
  runSqliteRequest(
    (session) =>
      assemble({ ...ctx, hippoRoot: sessionRoot, store: inSqliteSession(sessionStore, session) }, 'timing-session'),
    'hook',
  );

// With no global store a context query searches the local store alone, a separate load path; reach is probed afresh.
const withHome = (home, run) => async () => {
  process.env.HIPPO_HOME = home;
  try {
    await run();
  } finally {
    process.env.HIPPO_HOME = globalRoot;
  }
};
const withoutGlobal = (run) => withHome(path.join(tmp, 'no-global'), run);

// Answers from a store worker thread, as serve() does by default; the counts below are this thread's, so its ceilings are zero.
const served = workerSqliteStore(localRoot, createSqliteExecutor(localRoot, { globalRoot }), { globalRoot });

function mintKey(root) {
  const db = openHippoDb(root);
  try {
    return createApiKey(db, { tenantId: 'default', label: 'timing', role: 'admin' }).keyId;
  } finally {
    closeHippoDb(db);
  }
}
const keyId = mintKey(localRoot);
// Every authenticated request starts with this read.
const keyLookup = async () => {
  if ((await served.findApiKey(keyId)) === null) {
    throw new Error('the served store did not find the key the script minted');
  }
};

// The request benchmarks/a1/p99-recall.ts times, through a real server and socket. serve() answers it from store worker threads, where this thread
// counts nothing, so its work is counted on a second server over a copy of the store, in process.
// Every request sends the one local key, which the per-caller limiter would otherwise throttle.
const unthrottled = { perCaller: 'off' };
const server = await serve({ hippoRoot: localRoot, port: 0, rateLimits: unthrottled });
const inProcess = sqliteStore(copyRoot, { globalRoot });
const inProcessServer = await serve({ hippoRoot: copyRoot, port: 0, store: inProcess, rateLimits: unthrottled });
// Each server's own local key, as the CLI on this machine sends it.
const keyOf = new Map([
  [server.url, readLocalKey(localRoot)],
  [inProcessServer.url, readLocalKey(copyRoot)],
]);
const keyed = (url, headers = {}) => ({ headers: { ...headers, authorization: `Bearer ${keyOf.get(url)}` } });
const httpRecall = (url, limit) => async () => {
  const res = await fetch(`${url}/v1/memories?q=${encodeURIComponent('kafka redis')}&limit=${limit}`, keyed(url));
  const body = await res.json();
  if (!res.ok || body.results.length === 0) {
    throw new Error(`GET /v1/memories failed: ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  }
};
const httpContext = (url) => async () => {
  const res = await fetch(`${url}/v1/context?q=${encodeURIComponent('kafka redis')}`, keyed(url));
  if (!res.ok) throw new Error(`GET /v1/context failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
};
const httpTool =
  (url, name, args = {}) =>
  async () => {
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      ...keyed(url, { 'content-type': 'application/json' }),
      body: JSON.stringify(call),
    });
    const body = await res.json();
    if (!res.ok || body.error || body.result?.isError) {
      throw new Error(`POST /mcp ${name} failed: ${JSON.stringify(body).slice(0, 200)}`);
    }
  };

// The dashboard builds its snapshot on a reader thread, so a statement on this thread during one of its reads fails here.
const dashboardToken = randomBytes(16).toString('hex');
const dashboard = await serveDashboard({ hippoRoot: localRoot, port: 0, token: dashboardToken, tenantId: 'default' });
const minted = await fetch(`${dashboard.url}/api/overview?token=${dashboard.ticket()}`);
const dashboardCookie = (minted.headers.get('set-cookie') ?? '').split(';')[0];
const dashboardRead = (pathAndQuery) => async () => {
  const res = await fetch(`${dashboard.url}${pathAndQuery}`, { headers: { cookie: dashboardCookie } });
  if (!res.ok) throw new Error(`GET ${pathAndQuery} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
};

// Each case: label, request, and its ceilings on statements run, rows read and stores opened.
const cases = [
  ['contextGet, no query', inHook((c) => contextGet(c, { currentProject: 'proj' })), [59, 917, 3]],
  ['contextGet, query', inHook((c) => contextGet(c, { q: 'kafka redis', currentProject: 'proj' })), [69, 661, 3]],
  [
    'contextGet, pinned only',
    inHook((c) => contextGet(c, { pinnedOnly: true, includeRecent: 5, currentProject: 'proj' })),
    [29, 141, 3],
  ],
  [
    'contextGet, local query',
    withoutGlobal(inHook((c) => contextGet(c, { q: 'kafka redis', currentProject: 'proj' }))),
    [46, 393, 2],
  ],
  ['hook FTS replay, one store', withoutGlobal(promptHookAt(replayRoots.one, replayStores.one)), [221, 1664, 13]],
  [
    'hook FTS replay, two stores',
    withHome(replayRoots.global, promptHookAt(replayRoots.one, replayStores.one)),
    [390, 3302, 26],
  ],
  [
    'hook FTS replay, mixed tenant and scope',
    withoutGlobal(promptHookAt(replayRoots.mixed, replayStores.mixed)),
    [223, 1406, 13],
  ],
  [
    'hook FTS replay, 5% visible',
    withoutGlobal(promptHookAt(replayRoots.sparse, replayStores.sparse)),
    [234, 1677, 13],
  ],
  [
    'ambient tallies, 2 stores',
    () => {
      for (const root of [localRoot, globalRoot]) {
        loadAmbientTallies(root, 'default', { project: ['proj'], currentProject: ['proj'], now: new Date() });
      }
    },
    [19, 6, 2],
  ],
  ['assemble, 3000-row session', assembleSession, [12, 4000, 1]],
  ['mcp hippo_context', tool('hippo_context'), [63, 1726, 2]],
  ['mcp hippo_recall', tool('hippo_recall', { query: 'kafka redis' }), [32, 1495, 1]],
  ['mcp hippo_status', tool('hippo_status'), [13, 4, 1]],
  ['mcp hippo_peers', tool('hippo_peers'), [10, 17, 1]],
  ['served predictions list', () => served.objects.listObjects('default', 'prediction', { limit: 20 }), [0, 0, 0]],
  ['served decisions list', () => served.objects.listObjects('default', 'decision', { limit: 20 }), [0, 0, 0]],
  ['served key lookup', keyLookup, [0, 0, 0]],
  // A running server reuses the read handle an earlier request returned to its store runtime, so it opens none.
  ['http recall, limit 10', httpRecall(inProcessServer.url, 10), [37, 281, 0]],
  // Fifty rows back, so one extra statement per returned row passes the ceiling, which ten rows would not.
  ['http recall, limit 50', httpRecall(inProcessServer.url, 50), [37, 333, 0]],
  // As serve() answers by default: a statement or an open on the server thread during a recall fails here.
  ['served http recall, limit 10', httpRecall(server.url, 10), [0, 0, 0]],
  ['served http recall, limit 50', httpRecall(server.url, 50), [0, 0, 0]],
  // Context reaches the global store too, which serve() also answers from worker threads.
  ['served http context', httpContext(server.url), [0, 0, 0]],
  ['served mcp hippo_context', httpTool(server.url, 'hippo_context'), [0, 0, 0]],
  ['served mcp hippo_recall', httpTool(server.url, 'hippo_recall', { query: 'kafka redis' }), [0, 0, 0]],
  ['dashboard overview, fresh', dashboardRead('/api/overview?fresh=1'), [0, 0, 0]],
  // Page 1 takes a new snapshot, so its list is sorted again; page 5 of that snapshot reads the list page 1 kept.
  ['dashboard page 1, fresh', dashboardRead('/api/projects/p%3Aproj/memories?fresh=1'), [0, 0, 0]],
  ['dashboard page 5', dashboardRead('/api/projects/p%3Aproj/memories?offset=400'), [0, 0, 0]],
  ['dashboard search', dashboardRead(`/api/search?q=${encodeURIComponent('kafka redis')}`), [0, 0, 0]],
];

let overworked = false;
let uncounted = false;
const summary = [
  '| request | median ms (not gated) | statements | rows read | store opens |',
  '| --- | ---: | ---: | ---: | ---: |',
];
console.log(
  `request-path work, ${MEMORIES} memories in each of the local and global stores; the time is the median of ${RUNS} and fails nothing`,
);
try {
  for (const [label, run, [maxStatements, maxRows, maxOpens]] of cases) {
    const ms = [];
    for (let r = 0; r < RUNS; r++) {
      const t = performance.now();
      await run();
      ms.push(performance.now() - t);
    }
    const median = ms.sort((a, b) => a - b)[Math.floor(RUNS / 2)];
    const work = await countWork(run);
    const overWork =
      MEMORIES === CEILING_MEMORIES &&
      (work.statements > maxStatements || work.rows > maxRows || work.opens > maxOpens);
    overworked ||= overWork;
    // A request that moves to a worker thread, or an open whose pragma text changes, counts nothing here, and the ceiling would pass it unread.
    uncounted ||= (maxStatements > 0 && work.statements === 0) || (maxOpens > 0 && work.opens === 0);
    console.log(
      `${label.padEnd(28)} ${median.toFixed(1).padStart(8)} ms  ${String(work.statements).padStart(4)} of ${maxStatements} statements, ${String(work.rows).padStart(6)} of ${maxRows} rows, ${String(work.opens).padStart(2)} of ${maxOpens} opens${overWork ? '  OVER CEILING' : ''}`,
    );
    summary.push(
      `| ${label} | ${median.toFixed(1)} | ${work.statements} of ${maxStatements} | ${work.rows} of ${maxRows} | ${work.opens} of ${maxOpens} |`,
    );
  }
} finally {
  // The threads hold the store's files until they exit, and Windows cannot remove a folder with an open file.
  await server.stop();
  await dashboard.stop();
  await inProcessServer.stop();
  await inProcess.close();
  for (const store of Object.values(replayStores)) await store.close();
  await served.close();
  process.chdir(os.tmpdir());
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Request-path work at ${MEMORIES} memories\n\n${summary.join('\n')}\n\n`,
  );
}
if (overworked) {
  console.error(
    'request-path work: a request ran more statements, read more rows or opened more stores than its ceiling; find the new query before raising a ceiling',
  );
}
if (uncounted) {
  console.error(
    'request-path work: a request with ceilings ran no statement or opened no store on this thread; count its work where it now runs',
  );
}
if (overworked || uncounted) process.exit(1);
