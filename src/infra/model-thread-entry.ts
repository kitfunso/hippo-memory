// Entry of the thread of model-thread.ts: the first message has it load the weights, the second
// holds a text's token ids, and the text's vector, Transformers.js's own bit for bit, is its answer.
// It says `idle` after each step that ran native code.
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { modelWithoutWeights } from './onnx-header.js';

/** Where the model and the packages are. */
export interface ModelFiles {
  /** The entry of the Transformers.js package, which the two packages are found from. */
  readonly packageUrl: string;
  /** The model's folder. */
  readonly folder: string;
}

interface Tensor {
  readonly data: Float32Array;
  readonly dims: readonly number[];
}

interface InputTensor {
  readonly dims: readonly number[];
}

interface Feeds {
  readonly input_ids: InputTensor;
  readonly attention_mask: InputTensor;
  readonly token_type_ids: InputTensor;
}

interface InferenceSession {
  run(feeds: Feeds): Promise<{ readonly last_hidden_state: Tensor }>;
}

interface SessionOptions {
  readonly logSeverityLevel: number;
  readonly intraOpNumThreads: number;
  readonly extra: {
    readonly session: { readonly model_external_initializers_file_folder_path: string };
  };
}

interface OnnxRuntime {
  readonly env: { logLevel?: string };
  readonly InferenceSession: {
    create(model: Uint8Array, options: SessionOptions): Promise<InferenceSession>;
  };
  readonly Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => InputTensor;
}

// More threads finish one text no sooner and take the cores from the store reads beside them.
const COMPUTE_THREADS = 2;

// SAFETY: model-thread.ts starts this thread and passes these.
const files = workerData as ModelFiles;
const ort = loadRuntime(files);
// The runtime refuses a weights file that a link takes out of its folder, as a Hugging Face cache does.
const weights = fs.realpathSync(path.join(files.folder, 'onnx', 'model.onnx'));
const model = modelWithoutWeights(weights);

parentPort?.once('message', async (loadBy: number) => {
  if (Date.now() > loadBy) throw new Error('the time to load the model has passed');
  const loading = loadSession();
  parentPort?.once('message', async (ids: BigInt64Array) => {
    parentPort?.postMessage(await vectorOf(await loading, ids));
  });
  await loading;
  parentPort?.postMessage('idle');
});
parentPort?.postMessage('idle');

function loadRuntime({ packageUrl }: ModelFiles): OnnxRuntime {
  // SAFETY: `threadModelFiles` checked the package's version.
  const runtime = createRequire(packageUrl)('onnxruntime-node') as OnnxRuntime;
  // As the package sets it; the runtime warns on stderr without it.
  runtime.env.logLevel = 'error';
  return runtime;
}

function loadSession(): Promise<InferenceSession> {
  return ort.InferenceSession.create(model, {
    logSeverityLevel: 3,
    intraOpNumThreads: COMPUTE_THREADS,
    extra: { session: { model_external_initializers_file_folder_path: path.dirname(weights) } },
  });
}

async function vectorOf(session: InferenceSession, ids: BigInt64Array): Promise<Float32Array> {
  const row = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, ids.length]);
  const { last_hidden_state } = await session.run({
    input_ids: row(ids),
    attention_mask: row(new BigInt64Array(ids.length).fill(1n)),
    token_type_ids: row(new BigInt64Array(ids.length)),
  });
  return unitLength(meanOfTokens(last_hidden_state));
}

function meanOfTokens({ data, dims }: Tensor): Float32Array {
  const [, tokens, size] = dims;
  const mean = new Float32Array(size);
  for (let k = 0; k < size; k++) {
    let sum = 0;
    for (let t = 0; t < tokens; t++) sum += data[k + t * size];
    mean[k] = sum / tokens;
  }
  return mean;
}

// The package adds the squares up in a Float32Array, and another rounding gives another vector.
function unitLength(vector: Float32Array): Float32Array {
  const length = new Float32Array(1);
  for (const x of vector) length[0] += x ** 2;
  length[0] **= 0.5;
  return vector.map((x) => x / length[0]);
}
