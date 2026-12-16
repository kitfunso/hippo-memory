// Both ONNX loads hand Transformers.js session options that cap the ORT thread count.
import * as os from 'node:os';
import { describe, it, expect } from 'vitest';
import { createLocalEmbedder } from '../../src/infra/local-embedder.js';
import { transformersCrossEncoder } from '../../src/infra/cross-encoder.js';
import { ortSessionOptions } from '../../src/infra/transformers.js';

const THREAD_CAP = os.availableParallelism() >= 8 ? { intraOpNumThreads: 4 } : {};

interface LoadOptions {
  readonly quantized: boolean;
  readonly session_options: object;
}

describe('ONNX session options', () => {
  it('caps ORT at 4 threads from 8 logical CPUs and keeps its default below that', () => {
    expect(ortSessionOptions(24)).toStrictEqual({ intraOpNumThreads: 4 });
    expect(ortSessionOptions(8)).toStrictEqual({ intraOpNumThreads: 4 });
    expect(ortSessionOptions(7)).toStrictEqual({});
    expect(ortSessionOptions(4)).toStrictEqual({});
  });

  it('the local embedder passes the thread cap with quantized to the pipeline', async () => {
    const loadOptions: LoadOptions[] = [];
    const pipeline = async (_task: string, _model: string, options: LoadOptions) => {
      loadOptions.push(options);
      return async () => ({ data: [1] });
    };
    const embedder = createLocalEmbedder({
      installed: () => true,
      load: async () => ({ name: 'stand-in', mod: { pipeline } }),
    });
    expect(await embedder.embed('x', 'Xenova/test-model')).toEqual([1]);
    expect(loadOptions).toHaveLength(1);
    expect(loadOptions[0]).toStrictEqual({ quantized: true, session_options: THREAD_CAP });
  });

  it('the cross-encoder passes the thread cap to the model load, not the tokenizer load', async () => {
    const tokenizerArgs: unknown[][] = [];
    const modelArgs: unknown[][] = [];
    const importModule = async () => ({
      name: 'stand-in',
      mod: {
        AutoTokenizer: {
          from_pretrained: async (...args: unknown[]) => {
            tokenizerArgs.push(args);
            return async () => ({ input_ids: {}, attention_mask: {} });
          },
        },
        AutoModelForSequenceClassification: {
          from_pretrained: async (...args: unknown[]) => {
            modelArgs.push(args);
            return async () => ({ logits: { data: [0] } });
          },
        },
      },
    });
    const score = await transformersCrossEncoder(importModule)();
    expect(await score('query', 'candidate')).toBe(0.5);
    expect(tokenizerArgs).toEqual([['Xenova/ms-marco-MiniLM-L-6-v2']]);
    expect(modelArgs).toStrictEqual([['Xenova/ms-marco-MiniLM-L-6-v2', { session_options: THREAD_CAP }]]);
  });
});
