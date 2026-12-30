// On a shared store recall trusts a source tag and a Slack or GitHub address to say who wrote a row, so a person's
// write can set neither, however the mark is spelled.
import { describe, expect, it } from 'vitest';
import { remember } from '../../src/api/memories/remember.js';
import { supersede } from '../../src/api/memories/promote.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, sessionDb } = sessionPerTest();
const store = (sharedStore: boolean): string =>
  makeRoot('source-marks', { config: { sharedStore, embeddings: { enabled: false } } });
const rows = (root: string): number => Number(sessionDb(root).prepare('SELECT COUNT(*) AS n FROM memories').get()!.n);

const pad = pick(['', ' ', '\t', '\n', '  ']);
const cased = (words: readonly string[]) =>
  map(both(pick(words), pick([0, 1, 2])), ([word, how]) =>
    how === 0 ? word : how === 1 ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1),
  );
const joined = map(
  both(pad, both(cased(['source', 'resource', 'sources', 'data-source']), pick(['slack', 'github', '', 'Wiki']))),
  (v) => ({
    text: `${v[0]}${v[1][0]}:${v[1][1]}`,
    claims: v[1][0].toLowerCase() === 'source',
  }),
);
const plain = map(pick(['ops', 'cedar', 'source', 'slack']), (text) => ({ text, claims: false }));
const tags = arr((rng) => (rng() < 0.4 ? joined(rng) : plain(rng)), 0, 4);
const refs = map(
  both(
    pad,
    both(cased(['slack', 'github', 'gh', 'https', 'my-slack', 'file']), pick(['T1/C1/1.2', 'alder/birch/issue/1'])),
  ),
  (v) => ({
    text: `${v[0]}${v[1][0]}://${v[1][1]}`,
    claims: ['slack', 'github'].includes(v[1][0].toLowerCase()),
  }),
);
const address = map(both(refs, pick([true, false])), ([ref, given]) =>
  given ? ref : { text: undefined, claims: false },
);

describe('the marks that say where a row came from', () => {
  it('on a shared store a person sets none of them, and a refused write stores nothing', async () => {
    const root = store(true);
    let refused = 0;
    let kept = 0;
    await forAll(20261230, 150, both(tags, address), async ([given, ref]) => {
      const before = rows(root);
      const claims = ref.claims || given.some((tag) => tag.claims);
      const content = `the cedar rack number ${refused + kept} stands in hall nine`;
      const write = remember(apiCtx(root), { content, tags: given.map((tag) => tag.text), artifactRef: ref.text });
      if (!claims) {
        await write;
        kept++;
        return expect(rows(root)).toBe(before + 1);
      }
      await expect(write).rejects.toThrow(BadRequestError);
      await expect(write).rejects.toThrow('only a connector or an importer can set');
      refused++;
      expect(rows(root)).toBe(before);
    });
    expect(Math.min(refused, kept)).toBeGreaterThan(20);
  });

  it('nor when a person replaces a row', async () => {
    const root = store(true);
    const { id } = await remember(apiCtx(root), { content: 'the birch key hangs by the door' });
    await forAll(20261230, 60, tags, async (given) => {
      if (!given.some((tag) => tag.claims)) return;
      const write = supersede(apiCtx(root), id, 'the birch key lies in the drawer', {
        tags: given.map((tag) => tag.text),
      });
      await expect(write).rejects.toThrow('only a connector or an importer can set');
      expect(rows(root)).toBe(1);
    });
  });

  it('an importer sets them on a shared store, and a person on a store of their own', async () => {
    const marks = { tags: ['source:slack'], artifactRef: 'slack://T1/C1/1.2' };
    const [shared, own] = [store(true), store(false)];
    await remember(apiCtx(shared), { content: 'the alder gate is green', ...marks, local: { importer: true } });
    await remember(apiCtx(own), { content: 'the alder gate is green', ...marks });
    expect([rows(shared), rows(own)]).toEqual([1, 1]);
  });
});
