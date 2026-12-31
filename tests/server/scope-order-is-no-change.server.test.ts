// A sign-in service may list a person's scopes in another order on each call. After a slow body the server asks it
// again, and only a real change of rights ends the request.
import { connect } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { serve } from '../_helpers/store-switch.js';

/** Longer than the server waits for a body before it checks the caller again. */
const SLOW_MS = 1_300;
// The second pair sorts one way by letter case and another way by alphabet.
const NAMES = ['slack:private:C1', 'slack:private:C2', 'team:private:Birch', 'team:private:alder'];

const orders = (names: readonly string[]): string[][] =>
  names.length < 2
    ? [[...names]]
    : names.flatMap((name, i) => orders(names.filter((_, j) => j !== i)).map((rest) => [name, ...rest]));

type Lists = Readonly<{ scopes: readonly string[]; reviewScopes: readonly string[] }>;

/** The status of a slow post per pair of answers: what the sign-in service says first, and after the body. */
async function statuses(pairs: ReadonlyArray<readonly [Lists, Lists]>): Promise<string[]> {
  const calls = pairs.map(() => 0);
  const handle = await serve({
    hippoRoot: makeRoot('scope-order'),
    port: 0,
    rateLimits: { perCaller: 'off', perAddress: 'off' },
    authResolver: async (token) => {
      const at = Number(token.slice('signed-in-'.length));
      const said = pairs[at]![Math.min(calls[at]!++, 1)]!;
      return {
        tenantId: 'default',
        subject: `ann${at}`,
        role: 'member',
        scopes: [...said.scopes],
        reviewScopes: [...said.reviewScopes],
      };
    },
  });
  onTestFinished(() => handle.stop());
  const post = (i: number): Promise<string> =>
    new Promise((resolve, reject) => {
      const text = JSON.stringify({ content: `the spare valve ${i} is in hall ten` });
      const socket = connect(handle.port, '127.0.0.1');
      socket.once('data', (chunk) => {
        resolve(chunk.toString('utf8').split('\r\n')[0]!);
        socket.destroy();
      });
      socket.on('error', reject);
      socket.write(
        `POST /v1/memories HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nAuthorization: Bearer signed-in-${i}\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text.slice(0, 5)}`,
      );
      setTimeout(() => socket.write(text.slice(5)), SLOW_MS);
    });
  const got = await Promise.all(pairs.map((_, i) => post(i)));
  expect(calls).toEqual(pairs.map(() => 2));
  return got;
}

const all = [1, 2, 3, 4].flatMap((count) =>
  orders(NAMES.slice(0, count)).map((order) => [NAMES.slice(0, count), order] as const),
);

describe('the second look at a signed-in caller after a slow body', () => {
  it.each(['scopes', 'reviewScopes'] as const)('takes the same %s in every order', async (list) => {
    const base: Lists = { scopes: NAMES, reviewScopes: [] };
    const got = await statuses(
      all.map(([first, then]) => [
        { ...base, [list]: first },
        { ...base, [list]: then },
      ]),
    );
    expect(new Set(got)).toEqual(new Set(['HTTP/1.1 200 OK']));
  });

  it.each(['scopes', 'reviewScopes'] as const)('ends the request when %s lost or gained a name', async (list) => {
    const base: Lists = { scopes: [], reviewScopes: [] };
    const got = await statuses([
      [
        { ...base, [list]: NAMES },
        { ...base, [list]: NAMES.slice(1) },
      ],
      [
        { ...base, [list]: NAMES.slice(1) },
        { ...base, [list]: NAMES },
      ],
      [
        { ...base, [list]: NAMES },
        { ...base, [list]: [...NAMES.slice(1), 'team:private:cedar'] },
      ],
    ]);
    expect(new Set(got)).toEqual(new Set(['HTTP/1.1 401 Unauthorized']));
  });
});
