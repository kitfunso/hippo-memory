import { afterEach, expect, it, vi } from 'vitest';
import type { Llm } from '../../src/base/ports/llm.js';
import { noModelLine } from '../../src/base/util/env.js';
import type { LineLog } from '../../src/base/util/log.js';
import { askModel } from '../../src/domain/llm/ask-model.js';

const usage = { inputTokens: 21, outputTokens: 3 };
const thrown = new Error('adapter failed');
const options = { what: 'follow-up rules', model: 'claude-sonnet-5-5', maxTokens: 4096 };

afterEach(() => vi.restoreAllMocks());

it.each([
  {
    name: 'success',
    send: async () => ({ ok: true, text: 'answer', usage }),
    result: { ok: true, text: 'answer', usage },
    logs: [],
  },
  {
    name: 'HTTP 401',
    send: async () => ({ ok: false, failure: { kind: 'http', status: 401, detail: 'denied' } }),
    result: { ok: false, stop: true },
    logs: [['follow-up rules skipped: HTTP 401: denied', { fields: { llmFailure: 'http', status: 401 } }]],
  },
  {
    name: 'HTTP 500',
    send: async () => ({ ok: false, failure: { kind: 'http', status: 500, detail: 'busy' }, usage }),
    result: { ok: false, stop: false, usage },
    logs: [['follow-up rules skipped: HTTP 500: busy', { fields: { llmFailure: 'http', status: 500 } }]],
  },
  {
    name: 'timeout',
    deadline: [50.5, 50],
    send: async ({ signal }) => {
      await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
      return { ok: false, failure: { kind: 'request', message: 'aborted' } };
    },
    result: { ok: false, stop: true },
    logs: [['follow-up rules skipped: the model call passed 0.05 s', { fields: { llmFailure: 'request' } }]],
  },
  {
    name: 'throw after timeout',
    deadline: [-1, 0],
    send: async () => {
      throw thrown;
    },
    result: { ok: false, stop: false },
    logs: [
      [
        'follow-up rules skipped: the model call threw: adapter failed',
        { fields: { errorClass: 'Error', stack: thrown.stack, cause: undefined } },
      ],
    ],
  },
] satisfies { name: string; deadline?: [number, number]; send: Llm['send']; result: object; logs: unknown[] }[])(
  'askModel handles $name',
  async ({ send, deadline, result, logs }) => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const log = vi.fn<LineLog>();
    const llm = { send: vi.fn<Llm['send']>(send) };
    const reply = askModel(llm, 'prompt', { ...options, timeoutMs: deadline?.[0] ?? 20_000, log });
    if (deadline) controller.abort();
    expect(await reply).toStrictEqual(result);
    expect(log.mock.calls).toStrictEqual(logs);
    expect(timeout.mock.calls).toEqual([[deadline?.[1] ?? 20_000]]);
    const request = { model: options.model, maxTokens: 4096, prompt: 'prompt', signal: controller.signal };
    expect(llm.send.mock.calls).toEqual([[request]]);
  },
);

it('names the switch and both missing model settings', () => {
  expect(noModelLine('capture.followUpRules is "model"', 'follow-up rules')).toBe(
    'capture.followUpRules is "model" but no model is set: ANTHROPIC_API_KEY is not set ' +
      'and neither is HIPPO_LLM_BASE_URL; follow-up rules skipped',
  );
});
