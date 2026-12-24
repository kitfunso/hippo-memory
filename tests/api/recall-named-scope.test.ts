import { describe, expect, it } from 'vitest';
import { retrieve, type Actor } from '../../src/api/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { forAll, pick } from '../_helpers/property.js';

const { writeEntry, apiCtx } = sessionPerTest();

const RESTRICTED = [
  'slack:private:C1',
  'github:private:acme/app',
  'quarantine:private:team:ops',
  'Slack:Private:C2',
  'unknown:legacy',
];

const HINT =
  "or a grant: use an admin key, or ask an admin to run `hippo auth grant <your_key_id> <scope>`";

describe('a recall that names a restricted scope', () => {
  it('returns its rows only to a key that may read the scope, and refuses every other key with a 403', async () => {
    const root = makeRoot('named-scope');
    let run = 0;
    await forAll(0x8787, 3, pick(RESTRICTED), async (scope) => {
      const word = `rota${run++}`;
      const row = createMemory(`${word} the on-call rota for the private channel`, { scope });
      writeEntry(root, row);
      const callers: ReadonlyArray<readonly [string, Actor, boolean]> = [
        ['admin', { subject: 'api_key:admin', role: 'admin' }, true],
        ['member', { subject: 'api_key:member', role: 'member' }, false],
        ['viewer', { subject: 'api_key:viewer', role: 'viewer' }, false],
        ['member granted it', { subject: 'api_key:granted', role: 'member', scopes: [scope] }, true],
        ['member granted another', { subject: 'api_key:other', role: 'member', scopes: ['slack:private:C9'] }, false],
      ];
      const seen = [];
      const expected = [];
      for (const [caller, actor, reads] of callers) {
        const got = await retrieve(apiCtx(root, 'default', actor), { query: word, filter: { scope } }).then(
          (result) => result.results.map((r) => r.id),
          (e: Error & { status?: number }) => `${e.status} ${e.message}`,
        );
        seen.push({ caller, got });
        expected.push({ caller, got: reads ? [row.id] : `403 scope ${scope} requires admin role ${HINT}` });
      }
      expect(seen).toEqual(expected);
    });
  });
});
