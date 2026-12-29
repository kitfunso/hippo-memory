// `hippo recall` and `hippo context` on a store a `hippo serve` holds ask that server for the nearest rows and print
// what they print with no server; a server that does not answer costs one warn line and the local scan.
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { closeHippoDb, openHippoDb, withWriteScope } from '../../src/db/index.js';
import { embedAll } from '../../src/domain/search/embed-memories.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { serveKeyed } from '../_helpers/keyed-server.js';
import type { VectorCandidateSpec } from '../../src/base/ports/store/vectors.js';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { serverNearestAsk } from '../../src/surface/cli/server-nearest.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { startHashedEmbeddings, type HashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore, type MadeStore } from '../_helpers/make-root.js';
import { ROUTED_CLI_ENV } from '../_helpers/routed-cli-env.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';

// Past the graph threshold of 1,000 vectors, so the CLI asks the server; the first case fails if the threshold rises.
const ROWS = 1_100;
const QUERY = 'deploys pipelines';
const PROJECT = 'nearest-demo';
// In this order on every copy, so the retrieval bumps of the first leave the same store for the second.
const COMMANDS = [
  ['recall', QUERY, '--budget', '1500'],
  ['context', QUERY, '--budget', '1500'],
] as const;
const HOP_WARN = 'the hippo server did not answer the nearest-vector read, so this process scans its own store';

type Run = Awaited<ReturnType<typeof hippoRunAsync>>;

let embeddings: HashedEmbeddings;
let template: string;
let globalRoot: string;
// After the rows are written, and the same for every run, so a strength reads alike on each.
let fakeNow: string;

// Each case gets its own copy, so one case's retrieval bumps never reach the store another reads; the project file
// gives every copy the project its rows came from.
function copyOfTemplate(): MadeStore {
  const made = makeStore('nearest-run', { init: false });
  copyTree(template, made.root);
  writeFileSync(join(made.base, '.hippo-project.json'), JSON.stringify({ id: PROJECT }));
  return made;
}

function run(base: string, args: readonly string[], apiKey = ''): Promise<Run> {
  return hippoRunAsync(args, {
    cwd: base,
    env: {
      ...process.env,
      ...ROUTED_CLI_ENV,
      HIPPO_HOME: globalRoot,
      HIPPO_FAKE_NOW: fakeNow,
      HIPPO_API_KEY: apiKey,
      OPENAI_API_KEY: 'sk-test',
    },
    timeout: 25_000,
  });
}

async function runAll(base: string, apiKey = ''): Promise<Run[]> {
  const runs: Run[] = [];
  for (const args of COMMANDS) runs.push(await run(base, args, apiKey));
  return runs;
}

function mintMemberKey(root: string): string {
  const db = openHippoDb(root);
  try {
    return createApiKey(db, { tenantId: 'default', label: 'nearest-cli' }).plaintext;
  } finally {
    closeHippoDb(db);
  }
}

function recordingStore(root: string) {
  const local = sqliteStore(root);
  const asked: VectorCandidateSpec[] = [];
  const store = {
    ...local,
    vectors: {
      ...local.vectors,
      nearestEntries: (query: readonly number[], spec: VectorCandidateSpec) => {
        asked.push(spec);
        return local.vectors.nearestEntries(query, spec);
      },
    },
  };
  return { store, asked };
}

beforeAll(async () => {
  embeddings = await startHashedEmbeddings();
  vi.stubEnv('OPENAI_API_KEY', 'sk-test');
  globalRoot = makeRoot('nearest-global');
  template = makeRoot('nearest-template', {
    config: { embeddings: { provider: 'openai', model: 'hashed-16', apiBaseUrl: embeddings.url } },
  });
  const db = openHippoDb(template);
  try {
    withWriteScope(db, 'seed_rows', () => {
      for (let i = 0; i < ROWS; i++) {
        const text = `${i % 9 === 0 ? 'deploy pipeline' : 'release notes'} step ${i} touches service ${i % 37}`;
        const entry = createMemory(text, { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
        writeEntryDbOnly(db, { ...entry, originProject: PROJECT });
      }
    });
  } finally {
    closeHippoDb(db);
  }
  expect(await embedAll(localIndex(template))).toBe(ROWS);
  fakeNow = new Date(Date.now() + 60_000).toISOString();
}, 60_000);

restubBeforeEach('OPENAI_API_KEY');

afterAll(async () => {
  await embeddings.close();
  vi.unstubAllEnvs();
});

describe('hippo recall and hippo context beside a hippo serve on the same store', () => {
  it('print byte for byte what they print with no server, and the server answered the nearest-row reads', async () => {
    const direct = await runAll(copyOfTemplate().base);
    const { base, root } = copyOfTemplate();
    const { store, asked } = recordingStore(root);
    const server = await serveKeyed({ hippoRoot: root, port: 0, store, autoSleep: false }, serve);
    let hopped: Run[];
    try {
      hopped = await runAll(base);
    } finally {
      await server.stop();
    }

    for (const [i, [command]] of COMMANDS.entries()) {
      expect(direct[i].status, direct[i].stderr).toBe(0);
      expect(direct[i].stdout, command).toContain('deploy pipeline');
      expect(hopped[i].status, hopped[i].stderr).toBe(0);
      expect(hopped[i].stdout, command).toBe(direct[i].stdout);
      expect(hopped[i].stderr, command).not.toContain(HOP_WARN);
    }
    expect(asked.length).toBeGreaterThanOrEqual(COMMANDS.length);
    expect(asked.every((spec) => spec.tenantId === 'default')).toBe(true);
  }, 60_000);

  it('asks the daemon with HIPPO_API_KEY set to a configured key, and the daemon answers the nearest-row reads', async () => {
    const direct = await runAll(copyOfTemplate().base);
    const { base, root } = copyOfTemplate();
    const key = mintMemberKey(root);
    const { store, asked } = recordingStore(root);
    const server = await serveKeyed({ hippoRoot: root, port: 0, store, autoSleep: false }, serve);
    let hopped: Run[];
    try {
      hopped = await runAll(base, key);
    } finally {
      await server.stop();
    }

    for (const [i, [command]] of COMMANDS.entries()) {
      expect(hopped[i].status, hopped[i].stderr).toBe(0);
      expect(hopped[i].stdout, command).toBe(direct[i].stdout);
      expect(hopped[i].stderr, command).not.toContain(HOP_WARN);
    }
    expect(asked.length).toBeGreaterThanOrEqual(COMMANDS.length);
  }, 60_000);

  it('scans its own store after one warn line when the server takes the read and never answers', async () => {
    const direct = await run(copyOfTemplate().base, COMMANDS[0]);
    const { base, root } = copyOfTemplate();
    const startedAt = new Date().toISOString();
    const posts: string[] = [];
    const stalled = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ started_at: startedAt }));
        return;
      }
      posts.push(`${req.method} ${req.url}`);
    });
    const port = await boundPort(stalled.listen(0, '127.0.0.1'));
    const url = `http://127.0.0.1:${port}`;
    writeFileSync(
      join(root, 'server.pid'),
      JSON.stringify({ schema: 1, pid: process.pid, port, url, started_at: startedAt }),
    );
    let fellBack: Run;
    try {
      fellBack = await run(base, COMMANDS[0]);
    } finally {
      stalled.closeAllConnections();
      stalled.close();
    }

    expect(fellBack.status, fellBack.stderr).toBe(0);
    expect(fellBack.stdout).toBe(direct.stdout);
    expect(posts).toContain('POST /v1/vectors/nearest');
    expect(fellBack.stderr.split(HOP_WARN)).toHaveLength(2);
  }, 60_000);
});

describe('serverNearestAsk beside a hippo serve on the same store', () => {
  const QUERY = Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0));
  const NAMED: VectorCandidateSpec = {
    tenantId: 'default',
    includeSuperseded: false,
    scope: { mode: 'default-deny' },
  };
  let root: string;
  let key: string;
  let server: ServerHandle;

  beforeAll(async () => {
    root = copyOfTemplate().root;
    key = mintMemberKey(root);
    server = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0, autoSleep: false });
    // With the member key: its row read starts the second reader thread, which a local-key read never does.
    const warm = await fetch(`${server.url}/v1/vectors/nearest`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ vector: QUERY, spec: NAMED }),
    });
    await warm.body?.cancel();
  }, 60_000);

  afterAll(async () => {
    await server.stop();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The paths this server is asked for while the case runs. */
  function askedPaths(): string[] {
    const paths: string[] = [];
    const note = (req: IncomingMessage): void => void paths.push(String(req.url));
    server.server?.on('request', note);
    onTestFinished(() => void server.server?.off('request', note));
    return paths;
  }

  it('asks with a configured HIPPO_API_KEY for a read that names a scope, and the daemon answers its ids', async () => {
    vi.stubEnv('HIPPO_API_KEY', key);
    const asked = askedPaths();
    const ids = await serverNearestAsk(root)(QUERY, NAMED);
    expect(asked).toEqual(['/health', '/v1/vectors/nearest']);
    expect(ids?.length).toBeGreaterThan(0);
  });

  it('names what the server said to a wrong HIPPO_API_KEY, and answers no ids', async () => {
    vi.stubEnv('HIPPO_API_KEY', 'hk_wrong.key');
    const logged: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => logged.push(String(line)) > 0);
    expect(await serverNearestAsk(root)(QUERY, NAMED)).toBeUndefined();
    expect(logged.join('')).toMatch(/answered 401 to \/v1\/vectors\/nearest: .*invalid api key/);
  });

  it('asks that server nothing for a copy of the store folder, which carries the pidfile along', async () => {
    const copy = makeStore('nearest-copy', { init: false });
    copyTree(root, copy.root);
    const asked = askedPaths();

    expect(await serverNearestAsk(copy.root)(QUERY, NAMED)).toBeUndefined();

    expect(asked).toEqual([]);
  });
});
