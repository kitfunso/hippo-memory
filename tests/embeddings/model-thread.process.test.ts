// The model's thread on stand-in packages and a small model file, in a child process: what it asks of the runtime,
// what it answers, and that the process ends clean whatever the thread does and whenever the process ends.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as localModel from '../../src/base/embeddings/local.js';
import { threadModelFiles } from '../../src/infra/model-thread.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeStandIns, standInModel, type StandIns } from '../_helpers/model-stand-ins.js';

const THREAD = pathToFileURL(path.join(import.meta.dirname, '../../dist/infra/model-thread.js')).href;

// Transformers.js 4.3.2's own mean_pooling and normalize gave these for the stand-in's hidden state of `abcd`.
const PACKAGE_VECTOR = [0.9200168251991272, 0.0065216380171477795, -0.05434698611497879, 0.38803747296333313];

const TAKE = `
  const early = startOnThread('abcd', Date.now() + 60_000);
  await early.take().then((vector) => (out.vector = vector), (err) => (out.failed = err.message));
  out.telemetry = process.env.ORT_DISABLE_TELEMETRY;
`;

function standIns(label: string, extra: StandIns = {}) {
  const dir = makeRoot(label, { init: false });
  return { dir, files: writeStandIns(dir, extra) };
}

/** Runs `body` in a child after the thread's boot, and gives what it put in `out` and what the runtime was asked. */
function child({ dir, files }: ReturnType<typeof standIns>, body: string) {
  const script = `
    import { bootModelThread, startOnThread } from ${JSON.stringify(THREAD)};
    const out = {};
    bootModelThread(${JSON.stringify(files)});
    ${body}
    console.log(JSON.stringify(out));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module'], {
    input: script,
    cwd: dir,
    env: { ...process.env, ORT_DISABLE_TELEMETRY: undefined },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
  const seen = path.join(dir, 'seen.jsonl');
  const asked = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : [];
  return { out: JSON.parse(run.stdout), asked: asked.map((line) => JSON.parse(line)) };
}

describe('the thread of the default embedding model', () => {
  it("gives the package's vector for ids cut at the model's limit, from a runtime set up as the package does", () => {
    const world = standIns('model-thread');
    const { out, asked } = child(world, TAKE);

    expect(out).toEqual({ vector: PACKAGE_VECTOR, telemetry: '1' });
    expect(asked).toEqual([
      { step: 'loaded', telemetry: '1' },
      {
        step: 'create',
        logLevel: 'error',
        options: {
          logSeverityLevel: 3,
          intraOpNumThreads: 2,
          extra: {
            session: {
              model_external_initializers_file_folder_path: fs.realpathSync(path.join(world.files.folder, 'onnx')),
            },
          },
        },
        model: standInModel.withoutWeights,
      },
      {
        step: 'run',
        input_ids: { type: 'int64', dims: [1, 4], data: ['101', '97', '98', '99'] },
        attention_mask: { type: 'int64', dims: [1, 4], data: ['1', '1', '1', '1'] },
        token_type_ids: { type: 'int64', dims: [1, 4], data: ['0', '0', '0', '0'] },
      },
    ]);
  });

  it('has the runtime read a linked model where it lies', () => {
    const world = standIns('model-thread-linked');
    const [linked, blobs] = ['onnx', 'blobs'].map((name) => path.join(world.files.folder, name));
    fs.renameSync(linked, blobs);
    fs.symlinkSync(blobs, linked, 'junction');
    const { asked } = child(world, TAKE);

    const { session } = asked[1].options.extra;
    expect(session.model_external_initializers_file_folder_path).toBe(fs.realpathSync(blobs));
  });

  it.each<[string, StandIns, string]>([
    ['the runtime throws at its load', { atLoad: "throw new Error('no runtime')" }, 'no runtime'],
    ['the thread ends at its boot', { atLoad: 'process.exit(3)' }, 'the model thread ended without a vector'],
    ['the model file is cut short', { model: standInModel.bytes.subarray(0, 700) }, 'the model file ends early'],
    [
      'the model file ends in zeros',
      { model: Buffer.concat([standInModel.bytes, Buffer.alloc(64)]) },
      'the model file has a bad field',
    ],
    ['the weights do not load', { onCreate: "throw new Error('bad weights')" }, 'bad weights'],
    ['the model throws on the ids', { onRun: "throw new Error('bad ids')" }, 'bad ids'],
  ])('fails without a word on stderr when %s', (_name, extra, message) => {
    expect(child(standIns('model-thread-fails', extra), TAKE).out).toMatchObject({ failed: message });
  });

  it('loads no weights when its boot ends after the time to load them by', () => {
    const world = standIns('model-thread-late', { atLoad: 'wait(300)' });
    const { out, asked } = child(world, TAKE.replace('60_000', '150'));

    expect(out.failed).toBe('the time to load the model has passed');
    expect(asked.map((line) => line.step)).toEqual(['loaded']);
  });

  // Ended inside native code, the real runtime aborts the process.
  it.each<[string, StandIns, string, string[]]>([
    ['its boot', { atLoad: 'wait(300)' }, '', ['loaded']],
    ['its load', { onCreate: 'wait(300)' }, "startOnThread('a', Date.now() + 60_000);", ['loaded', 'create']],
    [
      'its answer',
      { onRun: 'wait(300)' },
      "startOnThread('a', Date.now() + 60_000).take();",
      ['loaded', 'create', 'run'],
    ],
  ])('holds the process open to the end of %s, and no longer', (_name, extra, body, steps) => {
    const { asked } = child(standIns('model-thread-ends', extra), body);
    expect(asked.map((line) => line.step)).toEqual(steps);
  });
});

describe('threadModelFiles', () => {
  const filesOf = (extra: StandIns = {}) => {
    const { dir, files } = standIns('model-thread-files', extra);
    vi.stubEnv('HIPPO_MODEL_CACHE', path.join(dir, 'cache'));
    vi.spyOn(localModel, 'resolveTransformersPackage').mockReturnValue({ name: 'stand-in', url: files.packageUrl });
    return { files, found: threadModelFiles() };
  };

  it('names the package and the model folder that the thread runs from', () => {
    const { files, found } = filesOf();
    expect(found).toEqual(files);
  });

  it.each<[string, StandIns]>([
    ['another Transformers.js', { versions: { '@huggingface/transformers': '4.2.0' } }],
    ['a newer tokenizer', { versions: { '@huggingface/tokenizers': '0.2.1' } }],
    ['another runtime', { versions: { 'onnxruntime-node': '1.31.0' } }],
    ['no weights at full size', { missing: path.join('onnx', 'model.onnx') }],
    ['no tokenizer file', { missing: 'tokenizer.json' }],
  ])('names none for %s', (_name, extra) => {
    expect(filesOf(extra).found).toBeUndefined();
  });

  it('names none when no package is installed', () => {
    vi.spyOn(localModel, 'resolveTransformersPackage').mockReturnValue(null);
    expect(threadModelFiles()).toBeUndefined();
  });
});
