// Which model `hippo refine` asks, what the adapter does with no model named, and that a cut reply is refused.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/base/config/config.js';
import { Layer } from '../../src/base/memory/entry.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import { openAiChatLlm } from '../../src/infra/openai-chat-llm.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { forget } from '../../src/api/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { refineStore } from '../../src/surface/cli/refine-llm.js';
import { MEMORY_VERBS } from '../../src/surface/cli/verbs/memory.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { readEntry, writeEntry } from '../_helpers/root-forms.js';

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

it('keeps the old text when an own endpoint cuts its reply at the token limit', async () => {
  const root = makeRoot('refine-model');
  const old =
    '[Consolidated from 2 related memories]\n\nRoll back with scripts/rollback.sh and page the on-call person.';
  const entry = createMemory(old, { layer: Layer.Semantic });
  writeEntry(root, entry);
  const cut = {
    finish_reason: 'length',
    message: { content: 'The deploy is blue-green, and the rollback step is to' },
  };
  const fetcher = answering({ choices: [cut] });

  const result = await refineStore(root, {
    llm: openAiChatLlm({ baseUrl: new URL('http://127.0.0.1:9/v1'), model: 'm', fetcher }),
  });

  expect(result).toMatchObject({ refined: 0, failed: 1 });
  expect(readEntry(root, entry.id)?.content).toBe(old);
});

const merged = (text: string) =>
  createMemory(`[Consolidated from 2 related memories]\n\n${text}`, { layer: Layer.Semantic });

it('--all refines a row a second time, and without it the row counts as skipped', async () => {
  const root = makeRoot('refine-again');
  const row = merged('blue-green');
  writeEntry(root, row);
  const answer = (text: string): Llm => ({ send: async () => ({ ok: true, text }) });
  await refineStore(root, { llm: answer('Deploys are blue-green, said one model.') });

  expect(await refineStore(root, { llm: answer('unused answer') })).toMatchObject({ scanned: 1, skipped: 1 });
  await refineStore(root, { llm: answer('Deploys are blue-green, said another.'), all: true });

  expect(readEntry(root, row.id)?.content).toBe('Deploys are blue-green, said another.');
});

it('leaves a row alone that was forgotten or edited while the model wrote', async () => {
  const root = makeRoot('refine-race');
  const [gone, edited] = [merged('blue-green'), merged('canary')];
  for (const row of [gone, edited]) writeEntry(root, row);
  const llm: Llm = {
    send: async () => {
      if (readEntry(root, gone.id)) await forget(apiCtx(root), gone.id);
      writeEntry(root, { ...edited, content: 'edited by hand', pinned: true });
      return { ok: true, text: 'A rewrite of the text as it was.' };
    },
  };

  const result = await refineStore(root, { llm });

  expect(result).toMatchObject({ scanned: 2, refined: 0, skipped: 2 });
  expect(readEntry(root, gone.id)).toBeNull();
  expect(readEntry(root, edited.id)).toMatchObject({ content: 'edited by hand', pinned: true });
});
