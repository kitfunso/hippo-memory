// Remember sends no content to a model for fact extraction unless the user asked for it or turned it on in config.
import { describe, expect, it, vi } from 'vitest';
import type { Llm } from '../../src/base/ports/llm.js';
import { extractRememberedFacts } from '../../src/api/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx } = sessionPerTest();

describe('remember fact extraction', () => {
  it('sends no content under the default config, and does when asked', async () => {
    const send = vi.fn<Llm['send']>(async () => ({ ok: true, text: '[]' }));
    const base = apiCtx(makeRoot('remember-extraction'));
    const ctx = { ...base, infra: { ...base.infra, llm: { send } } };
    const entry = createMemory('the build cache lives in /var/cache/hippo on the CI runners');

    await expect(extractRememberedFacts(ctx, entry, { requested: false })).resolves.toEqual({ status: 'off' });
    expect(send).not.toHaveBeenCalled();
    await expect(extractRememberedFacts(ctx, entry, { requested: true })).resolves.toMatchObject({ status: 'ran' });
    expect(send).toHaveBeenCalledOnce();
  });
});
