// The prompt hook beside a `hippo serve`: it takes the prompt's vector from the model the server holds, prints what it
// prints with no server, and loads its own model when the server is gone, late, cold or on other model files.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { DEFAULT_EMBEDDING_MODEL } from '../../src/base/embeddings/local.js';
import * as localModel from '../../src/base/embeddings/local.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { createMemory } from '../../src/entry/memory.js';
import { getHippoRoot } from '../../src/host/project-identity.js';
import * as providers from '../../src/infra/embedding-provider.js';
import { createLocalEmbedder, modelWeightsStamp } from '../../src/infra/local-embedder.js';
import * as modelThread from '../../src/infra/model-thread.js';
import type { ServerHandle } from '../../src/server.js';
import * as hookInput from '../../src/surface/cli/stdin.js';
import { serverNearestAsk } from '../../src/surface/cli/server-nearest.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { hashedVector } from '../_helpers/hashed-embedding-server.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import type { InProcessResult } from '../_helpers/run-in-process.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { serve } from '../_helpers/store-switch.js';
import { trySymlink } from '../_helpers/symlink.js';

const WEIGHTS = 'weights-a';

/** The stamp of the model the server holds; undefined while it holds none. */
let held: string | undefined;
/** Whether the model's files are on this machine. */
let onDisk: boolean;
/** Which side embedded each prompt, in order. */
let embedded: string[];
/** How long the server's model works on one text. */
let workMs: number;
/** The prompts whose vector the hook started ahead of its store reads. */
let startedOn: string[];

// Only the server reads loadedStamp, so a provider that was asked for it embeds for the server.
function standIn(): EmbeddingProvider {
  let side = 'hook';
  return {
    kind: 'local',
    id: DEFAULT_EMBEDDING_MODEL,
    model: DEFAULT_EMBEDDING_MODEL,
    isAvailable: () => true,
    weightsOnDisk: () => onDisk,
    weightsStamp: () => (onDisk ? WEIGHTS : undefined),
    loadedStamp: () => {
      side = 'server';
      return held;
    },
    startQuery: (text) => {
      startedOn.push(text);
      return undefined;
    },
    embed: async (texts) => {
      embedded.push(side);
      if (side === 'server') {
        held ??= WEIGHTS;
        await sleep(workMs);
      }
      return texts.map(hashedVector);
    },
  };
}

const { writeEntry, sqliteStore } = sessionPerTest();

const realTimeout = globalThis.setTimeout;
/** The one limit of the hook's that ends in this row, and only once `due` says the server has been reached. */
let ending: { ms: number; due: () => boolean } | undefined;
/** How many loopback waits this file held: none means that the source file has a new name. */
let heldWaits: number;

// A stalled test machine must not end a loopback wait; the error still names the ms that the hook chose.
function loopbackTimer(run: () => void, ms?: number): NodeJS.Timeout {
  if (!new Error().stack?.includes('loopback-http')) return realTimeout(run, ms);
  heldWaits++;
  if (ending === undefined || ms !== ending.ms) return realTimeout(run, 60_000);
  const { due } = ending;
  const poll = setInterval(() => {
    if (!due()) return;
    clearInterval(poll);
    run();
  }, 5);
  return poll;
}

const NOTES = [
  'Alder keeps the build cache on the second disk so a restart does not lose it',
  'Birch parses each date in UTC, since the clock of the runner moves',
  'Cedar never writes a key or a password to the log file',
  'the upload of Alder failed on a proxy that cut the body at one megabyte',
];
const FILLER = 'the runner of Birch prints a long log before the upload of Alder stops ';
const PROMPTS = [
  'why does the build of Alder lose its cache on a restart?',
  'Birch parses a date wrong when the clock moves',
  'keep passwords out of the logging of Cedar',
  'uploads failing at a megabyte again',
  'cache',
  'ALDER CACHE RESTART',
  'alder   cache\t\trestart',
  'where does Alder keep the build cache?\nIt was there before the restart.',
  '`npm run build` prints "cache miss" on the second disk',
  '{"tool":"build","cache":"/mnt/disk2/alder"}',
  'C:\\Users\\Alder\\cache is empty after a restart',
  'https://alder.example/upload?size=1048577 answers 413',
  '1048576',
  '2026-12-28T23:59:59Z is parsed as the next day by Birch',
  '???',
  'a',
  '-1',
  '--help',
  '%s %d ${cache} $(restart)',
  '<b>cache</b> &amp; <script>restart</script>',
  'wie verliert Alder den Cache beim Neustart?',
  'pourquoi le téléversement d’Alder échoue-t-il à un mégaoctet ?',
  '¿por qué Cedar escribe la contraseña en el registro?',
  'por que o cache do Alder some depois de reiniciar?',
  'perché Birch legge la data in UTC?',
  'dlaczego pamięć podręczna Aldera znika po restarcie?',
  'yeniden başlatınca Alder önbelleği neden siliniyor? İSTANBUL ışık',
  'почему кэш сборки Alder пропадает после перезапуска?',
  'γιατί χάνεται η κρυφή μνήμη του Alder;',
  'למה המטמון של Alder נעלם אחרי הפעלה מחדש?',
  'لماذا يفقد Alder ذاكرة البناء بعد إعادة التشغيل؟',
  'Alder का बिल्ड कैश रीस्टार्ट के बाद क्यों खो जाता है?',
  'ทำไมแคชของ Alder หายหลังรีสตาร์ต',
  '重启后 Alder 的构建缓存为什么会丢失？',
  '再起動するとAlderのビルドキャッシュが消えるのはなぜ？',
  '재시작하면 Alder의 빌드 캐시가 왜 사라지나요?',
  'cache 🧊 restart 🔁 Alder 👩‍💻',
  'cafe\u0301 and caf\u00e9 cache',
  'zero\u200bwidth cache\u00a0restart',
  'half a pair \ud83d of the cache',
  FILLER.repeat(12),
  // Past the 4,000 characters that the hook and the server both keep.
  FILLER.repeat(80),
  `${'x'.repeat(3_999)}🧊 cache`,
];

let base: string;
let root: string;
let globalRoot: string;
let stops: Array<() => Promise<void>>;

const hookRun = (prompt: string): Promise<InProcessResult> =>
  runCliAs(['context', '--pinned-only', '--format', 'additional-context'], {
    env: { ...process.env, HIPPO_HOME: globalRoot },
    cwd: base,
    // A new session each time, so no row is left out as already shown.
    input: JSON.stringify({ session_id: `s-${Math.random()}`, prompt }),
  });

async function hook(prompt: string): Promise<string> {
  const { status, stdout, stderr } = await hookRun(prompt);
  expect(status, stderr).toBe(0);
  return stdout;
}

/** What the hook's store asks the server on a large store, by the root that the hook reads from its folder. */
const nearest = (vector: readonly number[]) =>
  serverNearestAsk(getHippoRoot(base))(vector, { tenantId: 'default', includeSuperseded: false, origin: '' });

async function started(): Promise<ServerHandle> {
  const handle = await serve({ hippoRoot: root, port: 0, autoSleep: false, keep: ['vectors'] });
  stops.push(() => handle.stop());
  return handle;
}

type Answer = (res: ServerResponse, startedAt: string) => void;
const HEALTHY: Answer = (res, startedAt) => void res.end(JSON.stringify({ started_at: startedAt }));
const cut: Answer = (res) => void res.destroy();
const upgrade: Answer = (res) => void res.socket?.write('HTTP/1.1 101 X\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
const ASKED = ['/health', '/v1/vectors/query'];
const notFound: Answer = (res) => void res.writeHead(404).end('{"error":"not found"}');
const half =
  (dies: boolean): Answer =>
  (res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': 9_000 });
    res.write('{"vector":[0.1,', () => dies && res.destroy());
  };

/** A server the pidfile names, which answers /health and a POST as told, or never when told nothing. */
async function standInServer(onHealth: Answer | undefined, onAsk: Answer | undefined): Promise<string[]> {
  const startedAt = new Date().toISOString();
  const asks: string[] = [];
  const server: Server = createServer((req, res) => {
    asks.push(String(req.url));
    (req.method === 'POST' ? onAsk : onHealth)?.(res, startedAt);
  });
  const port = await boundPort(server.listen(0, '127.0.0.1'));
  const info = { schema: 1, pid: process.pid, port, url: `http://127.0.0.1:${port}`, started_at: startedAt };
  fs.writeFileSync(path.join(root, 'server.pid'), JSON.stringify(info));
  stops.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  return asks;
}

beforeEach(async () => {
  held = undefined;
  onDisk = true;
  embedded = [];
  workMs = 0;
  startedOn = [];
  stops = [];
  ending = undefined;
  heldWaits = 0;
  vi.stubGlobal('setTimeout', loopbackTimer);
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
  vi.unstubAllGlobals();
});

describe('the prompt hook beside a hippo serve on its store', () => {
  it('prints the same notes for each prompt as with no server, and leaves its own model unloaded', async () => {
    const alone: string[] = [];
    for (const prompt of PROMPTS) alone.push(await hook(prompt));
    // A prompt with no word in it, as `???`, is never embedded.
    const asks = embedded.length;
    expect(asks).toBeGreaterThanOrEqual(40);
    expect(new Set(embedded)).toEqual(new Set(['hook']));
    expect(alone.join()).toContain('second disk');
    expect(startedOn).toHaveLength(asks);

    held = WEIGHTS;
    embedded = [];
    startedOn = [];
    await started();
    for (const [i, prompt] of PROMPTS.entries()) expect(await hook(prompt), prompt).toBe(alone[i]);
    expect(embedded).toEqual(Array(asks).fill('server'));
    expect(startedOn).toEqual([]);
    expect(heldWaits).toBeGreaterThanOrEqual(2 * asks);
  });

  it.each([
    ['an empty prompt', ''],
    ['a prompt of blanks', ' \n\t '],
  ])('prints the same for %s as with no server', async (_name, prompt) => {
    const alone = await hook(prompt);
    held = WEIGHTS;
    await started();
    expect(await hook(prompt)).toBe(alone);
  });

  it('asks the server nothing when this machine holds no model, and picks by words as with no server', async () => {
    onDisk = false;
    const alone = await hook(PROMPTS[0]);
    held = WEIGHTS;
    await started();
    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(alone).toContain('second disk');
    expect(embedded).toEqual([]);
  });

  it('takes no vector of a server whose model came from other files', async () => {
    const alone = await hook(PROMPTS[0]);
    held = 'weights-b';
    embedded = [];
    await started();

    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(embedded).toEqual(['hook']);
    // It answered in time, so the hook still asks it for the nearest rows of a large store.
    expect(await nearest(hashedVector(PROMPTS[0]))).toHaveLength(NOTES.length);
  });

  it('does not wait for a server that holds no model yet, which then loads one for the next prompt', async () => {
    const alone = await hook(PROMPTS[0]);
    embedded = [];
    await started();

    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(await hook(PROMPTS[0])).toBe(alone);
    // The server's own load must not run beside the hook's, and is one for both asks.
    await sleep(500);
    expect(embedded).toEqual(['hook', 'hook']);
    await vi.waitFor(() => expect(embedded).toContain('server'), { timeout: 10_000 });
    await sleep(500);
    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(embedded).toEqual(['hook', 'hook', 'server', 'server']);
  });

  // The clock stands still at 200 ms until /health is asked, and at 230 ms from then on.
  it.each([
    ['answers nothing', 200, undefined, undefined, ['/health'], 'did not answer /health within 50 ms'],
    ['breaks off /health', 200, cut, undefined, ['/health'], 'the /health probe failed (socket hang up)'],
    ['switches protocols at /health', 200, upgrade, undefined, ['/health'], 'did not answer /health within 50 ms'],
    ['stops half way through /health', 200, half(true), undefined, ['/health'], 'the /health probe failed (aborted)'],
    ['answers /health and then nothing', 200, HEALTHY, undefined, ASKED, 'no answer within 20 ms'],
    ['sends half an answer and stops', 200, HEALTHY, half(false), ASKED, 'no answer within 62 ms'],
    ['dies half way through its answer', 200, HEALTHY, half(true), ASKED, 'aborted'],
    ['is older and has no such route', 200, HEALTHY, notFound, ASKED, 'answered 404'],
    ['answers a slow machine nothing', 6_000, undefined, undefined, ['/health'], 'within 100 ms'],
    ['stops half way on a slow machine', 9_000, HEALTHY, half(false), ASKED, 'no answer within 500 ms'],
  ])(
    'leaves in time a server that %s, asks it nothing more, and prints the same notes',
    async (_name, ran, onHealth, onAsk, asked, said) => {
      const alone = await hook(PROMPTS[0]);
      embedded = [];
      const asks = await standInServer(onHealth, onAsk);
      const limit = /within (\d+) ms/.exec(said)?.[1];
      if (limit) ending = { ms: Number(limit), due: () => asks.length === asked.length };
      vi.stubEnv('HIPPO_LOG', 'debug');
      vi.spyOn(performance, 'now').mockImplementation(() => (asks.length === 0 ? ran : ran + 30));

      const { stdout, stderr } = await hookRun(PROMPTS[0]);
      expect(await nearest([1])).toBeUndefined();

      expect(stdout).toBe(alone);
      expect(asks).toEqual(asked);
      expect(embedded).toEqual(['hook']);
      const lines = stderr.split('\n').filter((line) => line.startsWith('[hippo]'));
      expect(lines.filter((line) => /gave no query vector|probe failed/.test(line))).toEqual([
        expect.stringContaining(said),
      ]);
      expect(lines.filter((line) => !line.startsWith('[hippo] debug:'))).toEqual([]);
    },
  );
});

describe('what the prompt hook starts ahead of its store reads', () => {
  const HOOK = ['context', '--pinned-only', '--format', 'additional-context'];
  const pidfile = (store = root): void => fs.writeFileSync(path.join(store, 'server.pid'), '{}');
  const noEmbeddings = (store = root): void =>
    fs.writeFileSync(path.join(store, 'config.json'), '{"embeddings":{"enabled":false}}');
  const lockOf = (store: string): string => path.join(store, 'embeddings.lock.db');
  const noVectors = (): void => fs.rmSync(lockOf(root));
  const onlyGlobal = (change: (store: string) => void): string => {
    fs.writeFileSync(lockOf(globalRoot), '');
    change(globalRoot);
    return makeRoot('prompt-vector-no-project', { init: false });
  };

  // `makeStore` writes its rows' vectors without the lock that a real embed takes.
  beforeEach(() => fs.writeFileSync(lockOf(root), ''));

  it.each<[string, string[], string, () => string | void, number]>([
    ['a thread for a prompt with words', HOOK, PROMPTS[0], () => {}, 1],
    ['none for a prompt with no word to search by', HOOK, 'ok', () => {}, 0],
    ['none for a call that is no prompt hook', ['context', '--budget', '500'], PROMPTS[0], () => {}, 0],
    ['none beside a server on the store', HOOK, PROMPTS[0], () => pidfile(), 0],
    ['none for stores that never held a vector', HOOK, PROMPTS[0], noVectors, 0],
    ['none with embeddings switched off', HOOK, PROMPTS[0], () => noEmbeddings(), 0],
    ['a thread in a folder with no store, for the global one', HOOK, PROMPTS[0], () => onlyGlobal(() => {}), 1],
    ['none there beside a server on the global store', HOOK, PROMPTS[0], () => onlyGlobal(pidfile), 0],
    ['none there with embeddings off in the global store', HOOK, PROMPTS[0], () => onlyGlobal(noEmbeddings), 0],
  ])('is %s', async (_name, args, prompt, prepare, boots) => {
    vi.spyOn(modelThread, 'threadModelFiles').mockReturnValue({ packageUrl: 'file:///stand-in', folder: '' });
    const boot = vi.spyOn(modelThread, 'bootModelThread').mockReturnValue(undefined);
    const cwd = prepare() ?? base;
    const env = { ...process.env, HIPPO_HOME: globalRoot };
    const run = await runCliAs(args, { env, cwd, input: JSON.stringify({ session_id: 's', prompt }) });
    expect(run.status, run.stderr).toBe(0);
    expect(boot).toHaveBeenCalledTimes(boots);
  });

  it('prints the same notes when the thread cannot be started', async () => {
    const alone = await hook(PROMPTS[0]);
    vi.spyOn(modelThread, 'threadModelFiles').mockImplementation(() => {
      throw new Error('no such folder');
    });
    expect(await hook(PROMPTS[0])).toBe(alone);
    expect(alone).toContain('second disk');
  });

  it('says once that a config value is wrong', async () => {
    fs.writeFileSync(path.join(root, 'config.json'), '{"embeddings":null}');
    const { stderr } = await hookRun(PROMPTS[0]);
    expect(stderr.split('must be an object')).toHaveLength(2);
  });

  it('is no vector with embeddings switched off', async () => {
    noEmbeddings();
    await hook(PROMPTS[0]);
    expect({ startedOn, embedded }).toEqual({ startedOn: [], embedded: [] });
  });

  it('is not even the read of its input when a flag is refused', async () => {
    const read = vi.spyOn(hookInput, 'readHookStdin');
    const env = { ...process.env, HIPPO_HOME: globalRoot };
    const run = await runCliAs([...HOOK, '--budget'], { env, cwd: base, input: '{}' });
    expect(run.status).toBe(1);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('a server whose model works 150 ms on a text', () => {
  it.each([
    ['a long prompt', FILLER.repeat(40), 'server', undefined],
    // 62 ms is what the hook allows this text at 200 ms run: less than the model's 150.
    ['a short prompt', PROMPTS[0], 'hook', 62],
  ])('gives the vector of %s, which the hook waits for in step with its length', async (_name, prompt, last, ms) => {
    const alone = await hook(prompt);
    held = WEIGHTS;
    embedded = [];
    workMs = 150;
    await started();
    vi.spyOn(performance, 'now').mockReturnValue(200);
    if (ms) ending = { ms, due: () => embedded.includes('server') };

    expect(await hook(prompt)).toBe(alone);
    expect(embedded.at(-1)).toBe(last);
  });
});

describe('POST /v1/vectors/query', () => {
  it('leaves the text it is sent in no log line and no file', async () => {
    held = WEIGHTS;
    vi.stubEnv('HIPPO_LOG', 'debug');
    const logged: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => logged.push(String(line)) > 0);
    const { url } = await started();
    const ask = (body: string): Promise<Response> =>
      fetch(`${url}/v1/vectors/query`, {
        method: 'POST',
        headers: { authorization: `Bearer ${readLocalKey(root)}`, 'content-type': 'application/json' },
        body,
      });

    const answered = await ask(JSON.stringify({ text: 'marigold-7731 deploys', weights: WEIGHTS }));
    expect(await answered.json()).toEqual({ vector: hashedVector('marigold-7731 deploys') });
    expect((await ask(JSON.stringify({ text: 'marigold-7731', weights: 7 }))).status).toBe(400);
    expect((await ask('{"text": marigold-7731}')).status).toBe(400);
    for (const stop of stops.splice(0)) await stop();

    expect(logged.join()).toContain('route=/v1/vectors/query');
    expect(logged.join()).not.toContain('marigold');
    const files = [root, globalRoot].flatMap((dir) =>
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name)),
    );
    expect(files.filter((file) => file.endsWith('hippo.db'))).not.toEqual([]);
    expect(files.filter((file) => fs.readFileSync(file).includes('marigold'))).toEqual([]);
  });
});

describe('modelWeightsStamp', () => {
  /** A model folder that lacks only its weights. */
  function modelFolder() {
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
    return { cache, weights };
  }

  it('moves when a model file is replaced by one of the same size and time, and is what a load records', async () => {
    const { cache, weights } = modelFolder();
    expect(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL)).toBeUndefined();
    const at = new Date('2026-01-01T00:00:00Z');
    fs.writeFileSync(weights, 'aaaa');
    fs.utimesSync(weights, at, at);
    const first = modelWeightsStamp(DEFAULT_EMBEDDING_MODEL);
    expect(first).toBe(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL));
    // Another spelling of one folder, as C:\\Models and c:\\models are on Windows.
    const link = path.join(makeRoot('weights-link', { init: false }), 'link');
    if (trySymlink(cache, link, 'junction')) {
      vi.stubEnv('HIPPO_MODEL_CACHE', link);
      expect(modelWeightsStamp(DEFAULT_EMBEDDING_MODEL)).toBe(first);
      vi.stubEnv('HIPPO_MODEL_CACHE', cache);
    }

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

  it.each([
    ['is what a load records that had to download the model first', false],
    ['is not what a load records whose model file was replaced meanwhile', true],
  ])('%s', async (_name, replaced) => {
    const { weights } = modelFolder();
    if (replaced) fs.writeFileSync(weights, 'a');
    const embedder = createLocalEmbedder({
      installed: () => true,
      load: async () => {
        fs.writeFileSync(weights, 'aaaa');
        return { name: 'stand-in', mod: { pipeline: async () => async () => ({ data: [1] }) } };
      },
    });
    await embedder.embed('x', DEFAULT_EMBEDDING_MODEL);
    const loaded = embedder.loadedStamp(DEFAULT_EMBEDDING_MODEL);
    expect(loaded).toBeDefined();
    expect(loaded === modelWeightsStamp(DEFAULT_EMBEDDING_MODEL)).toBe(!replaced);
  });
});
