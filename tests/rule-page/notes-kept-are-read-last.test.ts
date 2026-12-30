// The rule page keeps at most 1,000 notes. It keeps the ones it read last, since a note from an old message must still
// reach a join, and every note that a line of the page cites.
import { describe, expect, it } from 'vitest';
import type { Llm } from '../../src/base/ports/llm.js';
import { buildRulePage } from '../../src/domain/rule-page/build.js';
import type { Note, RulePage } from '../../src/domain/rule-page/page.js';
import { both, forAll, int } from '../_helpers/property.js';
import { mulberry32 } from '../_helpers/property.js';

const KEPT = 1_000;
const NOW = '2026-12-30T00:00:00.000Z';
const answers = (text: string): Llm => ({ send: async () => ({ ok: true, text }) });
const MESSAGE = { at: '2026-12-29T00:00:00.000Z', session: 's1', project: null, text: 'always ask Alder first' };

describe('the notes that a build keeps', () => {
  it('are the last 1,000 it read, whatever their dates, and each note a line cites', async () => {
    await forAll(20261230, 12, both(int(0, 1_500), int(1, 1_000_000)), async ([count, seed]) => {
      const rng = mulberry32(seed);
      const notes = Array.from({ length: count }, (_, i): Note => ({
        id: i + 1,
        rule: `Rule ${i + 1}.`,
        applies: 'always',
        at: new Date(Date.UTC(2026, 0, 1 + Math.floor(rng() * 300))).toISOString(),
        project: null,
        quote: `rule ${i + 1}`,
      }));
      const cited = [...new Set([1, 1 + Math.floor(rng() * count), 1 + Math.floor(rng() * count)])].filter(
        (id) => id <= count,
      );
      const line = { n: 1, text: 'Ask Alder first.', project: null, from: cited };
      const page: RulePage = {
        version: 1,
        readTo: '2026-12-01T00:00:00.000Z',
        nextId: count + 1,
        notes,
        dropped: [],
        page: cited.length === 0 ? null : { builtAt: NOW, joinedTo: '', lines: [line] },
      };
      const saved: RulePage[] = [];
      await buildRulePage({
        page,
        messages: [MESSAGE],
        now: NOW,
        say: () => {},
        save: (p) => void saved.push(p),
        read: answers('[{"rule": "Ask Alder first.", "applies": "always", "quote": "always ask Alder first"}]'),
        join: answers('none'),
      });
      const total = count + 1;
      const wanted = [...cited, ...Array.from({ length: total }, (_, i) => i + 1).slice(-KEPT)];
      expect(saved[0]!.notes.map((n) => n.id)).toEqual([...new Set(wanted)].sort((a, b) => a - b));
      expect(saved[0]!.notes.at(-1)!.quote).toBe('always ask Alder first');
    });
  });
});
