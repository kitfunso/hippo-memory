// Stand-ins for the packages and the model file that the model's thread runs from, so its tests need no download.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_EMBEDDING_MODEL, TRANSFORMERS_VERSION } from '../../src/base/embeddings/local.js';
import type { ModelFiles } from '../../src/infra/model-thread-entry.js';

export interface StandIns {
  /** Code that runs when the runtime loads, when it makes a session and when it runs one. `wait(ms)` blocks. */
  readonly atLoad?: string;
  readonly onCreate?: string;
  readonly onRun?: string;
  readonly model?: Uint8Array;
  readonly versions?: Readonly<Record<string, string>>;
  /** A model file to leave out. */
  readonly missing?: string;
}

const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
const number = (field: number, value: number): Buffer => Buffer.from([...varint(field * 8), ...varint(value)]);
const bytes = (field: number, ...body: readonly Uint8Array[]): Buffer => {
  const whole = Buffer.concat(body);
  return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(whole.length)]), whole]);
};
const text = (field: number, value: string): Buffer => bytes(field, Buffer.from(value));

const LARGE = Buffer.alloc(1500, 7);
const NAME = text(8, 'weights');

// An ONNX message of a version, a graph with a node, a small and a large weight, and a trailer.
const modelOf = (large: Buffer): Buffer =>
  Buffer.concat([
    number(1, 8),
    bytes(
      7,
      text(1, 'a node'),
      bytes(5, number(1, 3), bytes(9, Buffer.alloc(8, 5))),
      bytes(5, NAME, large, number(2, 1)),
    ),
    text(8, 'opset'),
  ]);

const whole = modelOf(bytes(9, LARGE));
const inFile = (key: string, value: string): Buffer => bytes(13, text(1, key), text(2, value));

/** A model file, and what the runtime is to be handed for it: the large weight names its bytes in `model.onnx`. */
export const standInModel = {
  bytes: whole,
  withoutWeights: modelOf(
    Buffer.concat([
      inFile('location', 'model.onnx'),
      inFile('offset', `${whole.indexOf(LARGE)}`),
      inFile('length', `${LARGE.length}`),
      number(14, 1),
    ]),
  ).toString('hex'),
};

const runtimeOf = ({ atLoad = '', onCreate = '', onRun = '' }: StandIns): string => `
const fs = require('node:fs');
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const saw = (line) => fs.appendFileSync('seen.jsonl', JSON.stringify(line, (k, v) => typeof v === 'bigint' ? String(v) : v) + '\\n');
${atLoad};
saw({ step: 'loaded', telemetry: process.env.ORT_DISABLE_TELEMETRY });
const env = (exports.env = {});
exports.Tensor = class { constructor(type, data, dims) { Object.assign(this, { type, data: [...data], dims }); } };
exports.InferenceSession = { create: async (model, options) => {
  ${onCreate};
  saw({ step: 'create', logLevel: env.logLevel, options, model: Buffer.from(model).toString('hex') });
  return { run: async (feeds) => {
    ${onRun};
    saw({ step: 'run', ...feeds });
    const rows = feeds.input_ids.data.map((id, t) => [Number(id) / 7, 0.1, -(t + 1) / 3, t * t * 1.7]);
    return { last_hidden_state: { data: new Float32Array(rows.flat()), dims: [1, rows.length, 4] } };
  } };
} };
`;

const TOKENIZER = `
exports.Tokenizer = class { encode(text) { return { ids: [101, ...[...text].map((c) => c.charCodeAt(0)), 102] }; } };
`;

/** Writes the three packages and the model under `dir`, and gives what the thread is started with. */
export function writeStandIns(dir: string, options: StandIns): ModelFiles {
  const packages = path.join(dir, 'node_modules');
  const add = (name: string, version: string, source: string): string => {
    const entry = path.join(packages, name, 'dist', 'index.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    const manifest = { name, version: options.versions?.[name] ?? version, main: 'dist/index.js' };
    fs.writeFileSync(path.join(packages, name, 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(entry, source);
    return entry;
  };
  add('@huggingface/tokenizers', '0.2.0', TOKENIZER);
  add('onnxruntime-node', '1.30.0', runtimeOf(options));
  const entry = add('@huggingface/transformers', TRANSFORMERS_VERSION, '');

  const folder = path.join(dir, 'cache', DEFAULT_EMBEDDING_MODEL);
  fs.mkdirSync(path.join(folder, 'onnx'), { recursive: true });
  const files = {
    'config.json': '{}',
    'tokenizer.json': '{}',
    'tokenizer_config.json': '{"model_max_length":4}',
    [path.join('onnx', 'model.onnx')]: options.model ?? standInModel.bytes,
  };
  for (const [name, body] of Object.entries(files)) {
    if (name !== options.missing) fs.writeFileSync(path.join(folder, name), body);
  }
  return { packageUrl: pathToFileURL(entry).href, folder };
}
