// Which model `hippo refine` asks, and what the adapter does with no model named.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/base/config/config.js';
import { Layer } from '../../src/base/memory/entry.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import { refineStore } from '../../src/surface/cli/refine-llm.js';
import { MEMORY_VERBS } from '../../src/surface/cli/verbs/memory.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const answering = (reply: JsonValue) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(reply)));
const sent = (fetcher: ReturnType<typeof answering>): string => String(fetcher.mock.calls[0][1]?.body);

it.each([
  ['the store setting', undefined, 'claude-sonnet-4-6'],
  ['--model over the store setting', 'claude-opus-5-6', 'claude-opus-5-6'],
])('refine asks %s', async (_name, model, asked) => {
  const root = makeRoot('refine-model');
  writeFileSync(join(root, 'config.json'), JSON.stringify({ extraction: { model: 'claude-sonnet-4-6' } }));
  writeEntry(root, createMemory('[Consolidated from 2 related memories]\n\nblue-green', { layer: Layer.Semantic }));
  const fetcher = answering({ content: [{ text: 'The deploy uses a blue-green strategy.' }] });

  const result = await refineStore(root, { llm: anthropicLlm({ apiKey: 'k', fetcher }), model });

  expect(result.refined).toBe(1);
  expect(sent(fetcher)).toContain(`"model":"${asked}"`);
});

it('refine help names the default model', () => {
  expect(MEMORY_VERBS.refine.usage?.join()).toContain(`(${DEFAULT_CONFIG.extraction.model})`);
});

it('asks the default model when none is named, and says a reply that is all thinking was cut', async () => {
  const fetcher = answering({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' });

  const reply = await anthropicLlm({ apiKey: 'k', fetcher }).send({ maxTokens: 10, prompt: 'p' });

  expect(sent(fetcher)).toContain(`"model":"${DEFAULT_CONFIG.extraction.model}"`);
  expect(reply).toMatchObject({ failure: { kind: 'unreadable', message: 'the reply was cut at the token limit' } });
});
