// Both ONNX loads hand Transformers.js session options that turn off ORT thread spinning.
import { describe, it, expect } from 'vitest';
import { createLocalEmbedder } from '../../src/infra/local-embedder.js';
import { transformersCrossEncoder } from '../../src/infra/cross-encoder.js';

const NO_SPIN = {
  extra: { session: { intra_op: { allow_spinning: '0' }, inter_op: { allow_spinning: '0' } } },
};

interface LoadOptions {
  readonly quantized: boolean;
  readonly session_options: object;
}

describe('ONNX session options', () => {
  it('the local embedder passes spinning off with quantized to the pipeline', async () => {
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
    expect(loadOptions[0]).toEqual({ quantized: expect.any(Boolean), session_options: NO_SPIN });
  });

  it('the cross-encoder passes spinning off to the model load, not the tokenizer load', async () => {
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
    expect(modelArgs).toEqual([['Xenova/ms-marco-MiniLM-L-6-v2', { session_options: NO_SPIN }]]);
  });
});
