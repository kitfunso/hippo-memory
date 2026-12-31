// Each sort here must give one answer for one set of items. The test shuffles the list just before the code sorts
// it, so a sort that leans on the order it was handed, or that is taken out, gives a second answer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactSecretsWide } from '../../src/base/util/secret-detect.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { checkPrompt, partsOf, type Check, type Message, type Note } from '../../src/domain/rule-page/page.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';
import { arr, both, forAll, int, map, mulberry32, pick } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { sqliteStore } = sessionPerTest();
const nativeSort = Array.prototype.sort;

afterEach(() => vi.restoreAllMocks());

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/** `run` while each array that the code sorts is shuffled first. */
async function shuffled<T>(seed: number, run: () => T | Promise<T>): Promise<T> {
  const random = mulberry32(seed);
  const spy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compare) {
    return nativeSort.call(shuffle(this, random), compare);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

const at = (n: number): string => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();

describe('the order that a list comes in changes nothing', () => {
  it('masks one text one way, whichever pattern finds its secret first', async () => {
    const long = runtimeJoin('hT4qLz8WbN', '2xRv6KpD3m');
    const pieces = [
      `--api-key ${long}`,
      `**password**: ${long}`,
      `password is ${long}`,
      `token: eyJ${long}.eyJ${long}.${long}`,
      `Bearer ${long}`,
      `https://alder:${long}@example.com`,
      `secret="${long}"`,
      'the cedar gate',
      '\n',
    ];
    let masked = 0;
    await forAll(1, 200, both(arr(pick(pieces), 1, 6), int(1, 1e6)), async ([parts, seed]) => {
      const text = parts.join(' ');
      const once = redactSecretsWide(text);
      if (once !== text) masked++;
      expect(once).not.toContain(long);
      expect(await shuffled(seed, () => redactSecretsWide(text))).toBe(once);
    });
    expect(masked).toBeGreaterThan(100);
  });

  it('keeps the same copy of a repeated note, whatever order the rows are read in', async () => {
    const store = sqliteStore(makeRoot('sort-order'));
    const copy = both(both(pick([0.2, 0.5, 0.9]), int(0, 2)), pick(['verified', 'stale'] as const));
    let ties = 0;
    await forAll(2, 60, both(arr(copy, 2, 7), int(1, 1e6)), async ([copies, seed]) => {
      const rows = copies.map(([[strength, retrievalCount], confidence], i) => ({
        ...createMemory('the cedar gate opens at nine'),
        id: `m_${(0x1000 + ((i * 7919) % 4096)).toString(16)}`,
        strength,
        retrievalCount,
        confidence,
      }));
      if (new Set(copies.map((c) => JSON.stringify(c))).size < copies.length) ties++;
      const kept = async (pages: typeof rows) =>
        (await deduplicateStore(store, { dryRun: true, pages: [pages] })).pairs.map((p) => [p.kept, p.removed]);
      const once = await kept(rows);
      expect(once).toHaveLength(rows.length - 1);
      expect(await kept(shuffle([...rows], mulberry32(seed)))).toEqual(once);
      expect(await shuffled(seed, () => kept(rows))).toEqual(once);
    });
    expect(ties).toBeGreaterThan(20);
  });

  it('prints the note numbers under a line in rising order, whatever order the line names them in', async () => {
    const ids = map(int(1, 1e6), (seed) =>
      shuffle(
        Array.from({ length: 24 }, (_, i) => i + 1),
        mulberry32(seed),
      ),
    );
    await forAll(3, 100, both(ids, int(1, 24)), ([order, cut]) => {
      const notes: Note[] = Array.from({ length: 24 }, (_, i) => ({
        id: i + 1,
        rule: `Rule ${i + 1}.`,
        applies: 'always',
        at: at(i),
        project: null,
        quote: `the quote ${i + 1}`,
      }));
      const line = { n: 1, text: 'A line.', project: null, from: order.slice(0, cut) };
      const check: Check = { lines: [line], open: notes.map((n) => n.id), refused: 0 };
      const under = checkPrompt(notes, check, []).split('LINE 1: ')[1]!.split('\n\n')[0]!;
      const numbers = [...under.matchAll(/^\[?(\d+)\]?/gm)].map((m) => Number(m[1]));
      expect(numbers).toEqual(nativeSort.call([...line.from], (a: number, b: number) => a - b));
    });
  });
});

describe('messages of one time', () => {
  it('stay in the order they came in and share a part', async () => {
    // Texts just under and over the cut at 3,000 characters, in two minutes, so one minute often outgrows a part.
    const message = map(both(int(0, 1), int(300, 600)), ([minute, size]) => ({ minute, size }));
    let large = 0;
    await forAll(4, 60, arr(message, 1, 40), (drawn) => {
      const messages: Message[] = drawn.map(({ minute, size }, i) => ({
        at: at(minute),
        session: 'session-1',
        project: null,
        text: `n${i} ${'cedar '.repeat(size)}`,
      }));
      const parts = partsOf(messages);
      const sent = parts.flat().map((m) => [m.at, Number(/^n(\d+)/.exec(m.text)![1])] as const);
      const want = [0, 1].flatMap((minute) =>
        drawn.flatMap((d, i) => (d.minute === minute ? [[at(minute), i] as const] : [])),
      );
      expect(sent).toEqual(want);
      for (const time of new Set(sent.map(([t]) => t))) {
        expect(parts.filter((part) => part.some((m) => m.at === time))).toHaveLength(1);
        const chars = parts.flat().reduce((sum, m) => sum + (m.at === time ? m.text.length : 0), 0);
        if (chars > 45_000) large++;
      }
    });
    expect(large).toBeGreaterThan(5);
  });
});
