// The default model on a thread of its own, so that a command reads its stores while it loads. The
// thread runs the two packages that Transformers.js itself runs the model on.
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  DEFAULT_EMBEDDING_MODEL,
  resolveTransformersPackage,
  TRANSFORMERS_VERSION,
} from '../base/embeddings/local.js';
import { earlyRead, type EarlyRead } from '../base/util/early-read.js';
import { envModelCache, stopOnnxTelemetry } from '../base/util/env.js';
import { isJsonObject, type JsonValue } from '../base/util/json.js';
import { log } from '../base/util/log.js';
import { readJsonFile } from '../host/json-file.js';
import { packageRoot } from '../host/package-root.js';
import type { ModelFiles } from './model-thread-entry.js';
import { modelWeightsOnDisk } from './local-embedder.js';
import { modelCacheDir } from './transformers.js';

interface BootedThread {
  readonly files: ModelFiles;
  /** Hands the thread its next step: the time to load the model by, then a text's token ids. */
  readonly send: (step: number | BigInt64Array) => void;
  readonly answer: EarlyRead<number[]>;
}

interface TokenizerConfig {
  readonly model_max_length: number;
}

interface Tokenizers {
  readonly Tokenizer: new (
    tokenizer: JsonValue,
    config: TokenizerConfig,
  ) => { encode(text: string): { readonly ids: readonly number[] } };
}

// The versions whose arithmetic the thread repeats; another may cut or round in another way.
const RUNS_ON = { '@huggingface/tokenizers': '0.2.0', 'onnxruntime-node': '1.30.0' };

let booted: BootedThread | undefined;

/** What the thread runs the default model from; undefined when only the package can run it. */
export function threadModelFiles(): ModelFiles | undefined {
  const pkg = resolveTransformersPackage();
  const dir = envModelCache() ?? modelCacheDir();
  if (!pkg || !dir || !modelWeightsOnDisk(DEFAULT_EMBEDDING_MODEL)) return undefined;
  const folder = path.join(dir, DEFAULT_EMBEDDING_MODEL);
  if (!fs.existsSync(path.join(folder, 'onnx', 'model.onnx'))) return undefined;
  const { resolve } = createRequire(pkg.url);
  const known =
    versionOf(fileURLToPath(pkg.url)) === TRANSFORMERS_VERSION &&
    Object.entries(RUNS_ON).every(([name, version]) => versionOf(resolve(name)) === version);
  if (known) return { packageUrl: pkg.url, folder };
  log.debug(`the model loads through ${pkg.name}, which has another version or runs on another`);
  return undefined;
}

/** The version of the package whose entry, one folder below its manifest, is `entry`. */
function versionOf(entry: string): JsonValue | undefined {
  const manifest = readJsonFile(path.join(path.dirname(entry), '..', 'package.json'));
  return isJsonObject(manifest) ? manifest['version'] : undefined;
}

/** Starts the thread, which loads the runtime and waits. */
export function bootModelThread(files: ModelFiles): void {
  const entry = path.join(packageRoot(), 'dist', 'infra', 'model-thread-entry.js');
  stopOnnxTelemetry();
  const thread = new Worker(entry, { execArgv: [], workerData: files });
  // A process that ends while its thread is inside native code aborts, so a busy thread holds it.
  let steps = 1;
  const send = (step: number | BigInt64Array): void => {
    steps++;
    thread.ref();
    thread.postMessage(step);
  };
  const answer = earlyRead(
    new Promise<number[]>((resolve, reject) => {
      thread.on('message', (done: 'idle' | Float32Array) => {
        if (done !== 'idle') resolve(Array.from(done));
        else if (--steps === 0) thread.unref();
      });
      thread.once('error', reject);
      thread.once('exit', () => reject(new Error('the model thread ended without a vector')));
    }),
  );
  booted = { files, send, answer };
}

/** Has the booted thread load the weights, unless `loadBy` (epoch ms) passes first; `take` gives
 * the vector of `text`. Undefined when no thread was booted. */
export function startOnThread(text: string, loadBy: number): EarlyRead<number[]> | undefined {
  if (!booted) return undefined;
  const { files, send, answer } = booted;
  booted = undefined;
  send(loadBy);
  return {
    take: async () => {
      send(idsOf(files, text));
      return answer.take();
    },
  };
}

function idsOf(files: ModelFiles, text: string): BigInt64Array {
  // SAFETY: `threadModelFiles` checked the package's version.
  const { Tokenizer } = createRequire(files.packageUrl)('@huggingface/tokenizers') as Tokenizers;
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(files.folder, file), 'utf8'));
  const config: TokenizerConfig = read('tokenizer_config.json');
  const { ids } = new Tokenizer(read('tokenizer.json'), config).encode(text);
  // The package cuts a long text here too, so its closing token goes.
  return BigInt64Array.from(ids.slice(0, config.model_max_length), BigInt);
}
