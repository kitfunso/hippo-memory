// HIPPO_MODEL_CACHE makes the local embedding backend load its model from a folder, with no download.
// The embedding runs in a child process: the backend loads Transformers.js by a dynamic import that vitest's VM cannot serve.
import { describe, it, expect, type TestContext } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeStore } from '../_helpers/make-root.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../');
// The CI job that has already fetched the weights points HIPPO_TEST_MODEL_CACHE at them (vitest blanks HIPPO_MODEL_CACHE for every test); a developer vendors them under benchmarks/.
const MODEL_CACHE =
  process.env.HIPPO_TEST_MODEL_CACHE || path.join(REPO_ROOT, 'benchmarks/longmemeval/data/model-cache');
const DIST_EMBEDDINGS = path.join(REPO_ROOT, 'dist/infra/local-embedder.js');
const MINILM_DIR = path.join(MODEL_CACHE, 'Xenova/all-MiniLM-L6-v2');

const DIST_THREAD = path.join(REPO_ROOT, 'dist/infra/model-thread.js');

// The weights are not in a clean checkout, so a test skips there; the job that has them sets the flag, and there a missing folder fails.
function needModel(ctx: TestContext): void {
  if (!process.env.HIPPO_REQUIRE_MODEL_CACHE && !(existsSync(DIST_EMBEDDINGS) && existsSync(MINILM_DIR))) ctx.skip();
  expect(existsSync(MINILM_DIR)).toBe(true);
}

/** Runs `body` in a child that has the package's embedder and the thread's module, and gives its stdout. */
function withModel(body: string): string {
  const input = `
import { getEmbedding } from '${url.pathToFileURL(DIST_EMBEDDINGS).href}';
import { bootModelThread, startOnThread, threadModelFiles } from '${url.pathToFileURL(DIST_THREAD).href}';
const files = threadModelFiles();
if (!files) throw new Error('the installed packages are not the versions that model-thread.ts names');
const soon = () => Date.now() + 60_000;
${body}`;
  const env = { ...process.env, HIPPO_MODEL_CACHE: MODEL_CACHE };
  const run = spawnSync(process.execPath, ['--input-type=module'], {
    input,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    cwd: REPO_ROOT,
  });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
  return run.stdout;
}

// Writes a line for each load of the package by a prompt hook.
const LOADS = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from 'node:module';
import { writeSync } from 'node:fs';
registerHooks({ load(url, context, next) {
  if (process.argv[2] === 'context' && url.includes('transformers.node')) writeSync(2, 'loaded ' + url);
  return next(url, context);
} });`)}`;

const LINE = 'the runner of Birch prints a long log before the upload of Alder stops ';
const TEXTS = [
  '',
  '???',
  'cache',
  'why does the build of Alder lose its cache on a restart?',
  'caf\u00e9 and cafe\u0301',
  '重启后 Alder 的构建缓存为什么会丢失？',
  'почему кэш сборки пропадает',
  'cache 🧊 restart 👩‍💻',
  'half a pair \ud83d of the cache',
  '[CLS] and [SEP] and [MASK]',
  'x'.repeat(3999),
  LINE.repeat(10),
  // 510 tokens and the two marks are the most that the model takes.
  'a '.repeat(510),
  'a '.repeat(511),
  LINE.repeat(56),
];

describe('local-cache: HIPPO_MODEL_CACHE', () => {
  it('produces a 384-dim embedding vector without network access', (ctx) => {
    needModel(ctx);

    // Build a tiny Node.js script that exercises getEmbedding() directly.
    // We use dist/infra/local-embedder.js (compiled output) so the regular import()
    // call works outside vitest's VM context.
    const script = `
import { getEmbedding } from '${url.pathToFileURL(DIST_EMBEDDINGS).href}';
const vector = await getEmbedding('hello world');
process.stdout.write(JSON.stringify({ length: vector.length, first3: vector.slice(0, 3) }));
`;

    const result = execFileSync(process.execPath, ['--input-type=module'], {
      input: script,
      env: {
        ...process.env,
        HIPPO_MODEL_CACHE: MODEL_CACHE,
      },
      timeout: 60_000,
      cwd: REPO_ROOT,
    });

    // SAFETY: result is this test's own script's stdout, written by the
    // process.stdout.write(JSON.stringify(...)) call in the script above.
    const parsed = JSON.parse(result.toString()) as { length: number; first3: number[] };

    expect(parsed.length).toBe(384);

    // Spot-check: values should be floats in [-1, 1] (model normalizes output).
    for (const v of parsed.first3) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
  }, 90_000); // allow up to 90 s for first model load + child process overhead
});

describe('the default model on its thread', () => {
  it("gives the package's own vector for each text, bit for bit", (ctx) => {
    needModel(ctx);
    const out = withModel(`
const differ = [];
for (const text of ${JSON.stringify(TEXTS)}) {
  bootModelThread(files);
  const vector = await startOnThread(text, soon()).take();
  const own = await getEmbedding(text);
  if (own.length !== 384 || JSON.stringify(vector) !== JSON.stringify(own)) differ.push(text.slice(0, 60));
}
console.log(JSON.stringify(differ));`);
    expect(JSON.parse(out)).toEqual([]);
  }, 90_000);

  it.for([
    ['its boot', ''],
    ['its load', 'startOnThread("cache", soon());'],
    ['its answer', 'startOnThread("cache", soon()).take();'],
    ['a load of the package beside it', 'await getEmbedding("cache");'],
  ])(
    'leaves no word on stderr and exit code 0 when the process ends during %s',
    { timeout: 90_000 },
    ([, body], ctx) => {
      needModel(ctx);
      for (const ms of [0, 20, 40, 60, 80, 120]) {
        withModel(`bootModelThread(files);
${body}
await new Promise((done) => setTimeout(done, ${ms}));`);
      }
    },
  );

  it('answers the installed prompt hook, which never loads the package', (ctx) => {
    needModel(ctx);
    const { base } = makeStore('model-thread-hook');
    const env = {
      ...process.env,
      HIPPO_HOME: path.join(base, '.hippo'),
      HOME: base,
      USERPROFILE: base,
      HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
      HIPPO_MODEL_CACHE: MODEL_CACHE,
    };
    const hippo = (args: string[], input = '') => {
      const run = spawnSync(process.execPath, ['--import', LOADS, HIPPO_BIN, ...args], {
        cwd: base,
        env,
        input,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(run.status, run.stderr).toBe(0);
      return run;
    };
    hippo(['remember', 'Always take a database snapshot before altering tables in production']);
    const input = JSON.stringify({
      session_id: 's',
      prompt: 'how do I back up postgres safely ahead of a schema migration?',
    });
    const { stdout, stderr } = hippo(['context', '--pinned-only', '--format', 'additional-context'], input);

    expect(stdout).toContain('database snapshot');
    expect(stderr).toBe('');
  }, 90_000);
});
