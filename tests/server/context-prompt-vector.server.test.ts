// The prompt hook beside a `hippo serve`: it takes the prompt's vector from the model the server holds, prints what it
// prints with no server, and loads its own model when the server is gone, late, cold or on other model files.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { DEFAULT_EMBEDDING_MODEL } from '../../src/base/embeddings/local.js';
import * as localModel from '../../src/base/embeddings/local.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { createMemory } from '../../src/entry/memory.js';
import * as providers from '../../src/infra/embedding-provider.js';
import { createLocalEmbedder, modelWeightsStamp } from '../../src/infra/local-embedder.js';
import type { ServerHandle } from '../../src/server.js';
import { hashedVector } from '../_helpers/hashed-embedding-server.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { serve } from '../_helpers/store-switch.js';

const WEIGHTS = 'weights-a';

/** The stamp of the model the server holds; undefined while it holds none. */
let held: string | undefined;
/** Which side embedded each prompt, in order. */
let embedded: string[];

// Only the server reads loadedStamp, so a provider that was asked for it embeds for the server.
function standIn(): EmbeddingProvider {
  let side = 'hook';
  return {
    kind: 'local',
    id: DEFAULT_EMBEDDING_MODEL,
    model: DEFAULT_EMBEDDING_MODEL,
    isAvailable: () => true,
    weightsOnDisk: () => true,
    weightsStamp: () => WEIGHTS,
    loadedStamp: () => {
      side = 'server';
      return held;
    },
    embed: async (texts) => {
      embedded.push(side);
      if (side === 'server') held ??= WEIGHTS;
      return texts.map(hashedVector);
    },
  };
}

const { writeEntry, sqliteStore } = sessionPerTest();

const NOTES = [
  'Alder keeps the build cache on the second disk so a restart does not lose it',
  'Birch parses each date in UTC, since the clock of the runner moves',
  'Cedar never writes a key or a password to the log file',
  'the upload of Alder failed on a proxy that cut the body at one megabyte',
];
const PROMPTS = [
  'why does the build of Alder lose its cache on a restart?',
  'Birch parses a date wrong when the clock moves',
  'keep passwords out of the logging of Cedar',
  'uploads failing at a megabyte again',
  'wie verliert Alder den cache?',
];

let base: string;
let root: string;
let globalRoot: string;
let stops: Array<() => Promise<void>>;

const hook = (prompt: string): Promise<string> =>
  runCliOut(['context', '--pinned-only', '--format', 'additional-context'], {
    env: { ...process.env, HIPPO_HOME: globalRoot },
    cwd: base,
    // A new session each time, so no row is left out as already shown.
    input: JSON.stringify({ session_id: `s-${Math.random()}`, prompt }),
  });

async function started(): Promise<ServerHandle> {
  const handle = await serve({ hippoRoot: root, port: 0, autoSleep: false });
  stops.push(() => handle.stop());
  return handle;
}

/** A server the pidfile names, which answers /health when `healthy` and never answers a POST. */
async function stalled(healthy: boolean): Promise<string[]> {
  const startedAt = new Date().toISOString();
  const posts: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method === 'POST') posts.push(String(req.url));
    else if (healthy) res.end(JSON.stringify({ started_at: startedAt }));
  });
  const port = await boundPort(server.listen(0, '127.0.0.1'));
  const info = { schema: 1, pid: process.pid, port, url: `http://127.0.0.1:${port}`, started_at: startedAt };
  fs.writeFileSync(path.join(root, 'server.pid'), JSON.stringify(info));
  stops.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  return posts;
}

beforeEach(async () => {
  held = undefined;
  embedded = [];
  stops = [];
  // The hook loads a model only in the first second of its process, which this worker is long past.
  vi.spyOn(performance, 'timeOrigin', 'get').mockImplementation(() => Date.now());
  vi.spyOn(providers, 'resolveEmbeddingProvider').mockImplementation(standIn);
  globalRoot = makeRoot('prompt-vector-global');
  ({ base, root } = makeStore('prompt-vector', {
    config: { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } },
  }));
  const rows = NOTES.map((content) => createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }));
  for (const row of rows) writeEntry(root, { ...row, originProject: '' });
  await sqliteStore(root).vectorWrites.writeVectors({
    tenantId: rows[0].tenantId,
    model: embeddingIndexIdentity(DEFAULT_EMBEDDING_MODEL),
    replaceIndex: false,
    rows: rows.map((row) => ({ memoryId: row.id, vector: hashedVector(row.content) })),
  });
});

afterEach(async () => {
  for (const stop of stops) await stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the prompt hook beside a hippo serve on its store', () => {
  it('prints the same notes for each prompt as with no server, and leaves its own model unloaded', async () => {
    const alone: string[] = [];
    for (const prompt of PROMPTS) alone.push(await hook(prompt));
    expect(embedded).toEqual(PROMPTS.map(() => 'hook'));
    expect(alone.join()).toContain('second disk');

    held = WEIGHTS;
    embedded = [];
    await started();
    for (const [i, prompt] of PROMPTS.entries()) expect(await hook(prompt), prompt).toBe(alone[i]);
    expect(embedded).toEqual(PROMPTS.map(() => 'server'));
  });

  it('takes no vector of a server whose model came from other files', async () => {
    const alone = await hook(PROMPTS[0]);
    held = 'weights-b';
    embedded = [];
    await started();

    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(embedded).toEqual(['hook']);
  });

  it('does not wait for a server that holds no model yet, which then loads one for the next prompt', async () => {
    const alone = await hook(PROMPTS[0]);
    embedded = [];
    await started();

    expect(await hook(PROMPTS[0])).toBe(alone);
    expect([...embedded].sort()).toEqual(['hook', 'server']);
    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(embedded).toHaveLength(3);
    expect(embedded[2]).toBe('server');
  });

  it.each([
    ['answers nothing', false, []],
    ['answers /health and then nothing', true, ['/v1/vectors/query']],
  ])('gives up in time on a server that %s, and prints the same notes', async (_name, healthy, asked) => {
    const alone = await hook(PROMPTS[0]);
    embedded = [];
    const posts = await stalled(healthy);

    const start = performance.now();
    expect(await hook(PROMPTS[0])).toBe(alone);
    // The ask ends after 100 ms; the rest is room for a busy runner.
    expect(performance.now() - start).toBeLessThan(3_000);
    expect(posts).toEqual(asked);
    expect(embedded).toEqual(['hook']);
  });
});

describe('modelWeightsStamp', () => {
  it('moves when a model file is replaced by one of the same size and time, and is what a load records', async () => {
    const cache = makeRoot('weights-stamp', { init: false });
    const dir = path.join(cache, ...DEFAULT_EMBEDDING_MODEL.split('/'));
    const weights = path.join(dir, 'onnx', 'model.onnx');
    vi.stubEnv('HIPPO_MODEL_CACHE', cache);
    const pkg = path.join(cache, 'transformers.js');
    fs.writeFileSync(pkg, '');
    vi.spyOn(localModel, 'resolveTransformersPackage').mockReturnValue({
      name: 'stand-in',
      url: pathToFileURL(pkg).href,
    });
    fs.mkdirSync(path.dirname(weights), { recursive: true });
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
      fs.writeFileSync(path.join(dir, file), '{}');
    }
    expect(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL)).toBeUndefined();
    const at = new Date('2026-01-01T00:00:00Z');
    fs.writeFileSync(weights, 'aaaa');
    fs.utimesSync(weights, at, at);
    const first = modelWeightsStamp(DEFAULT_EMBEDDING_MODEL);
    expect(first).toBe(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL));

    fs.writeFileSync(`${weights}.new`, 'bbbb');
    fs.utimesSync(`${weights}.new`, at, at);
    fs.renameSync(`${weights}.new`, weights);
    expect(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL)).not.toBe(first);

    const pipeline = async () => async () => ({ data: [1] });
    const embedder = createLocalEmbedder({
      installed: () => true,
      load: async () => ({ name: 'stand-in', mod: { pipeline } }),
    });
    expect(embedder.loadedStamp(DEFAULT_EMBEDDING_MODEL)).toBeUndefined();
    await embedder.embed('x', DEFAULT_EMBEDDING_MODEL);
    expect(embedder.loadedStamp(DEFAULT_EMBEDDING_MODEL)).toBe(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL));
  });
});
