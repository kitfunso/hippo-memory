// A full page: when a run joins it, which notes the join sees, and the stop of a join that would lose one.
import { describe, expect, it } from 'vitest';
import type { Llm } from '../../src/base/ports/llm.js';
import { buildRulePage, type BuildInput } from '../../src/domain/rule-page/build.js';
import { isFull, joinDue, notesToJoin } from '../../src/domain/rule-page/page.js';
import type { Line, Note, RulePage } from '../../src/domain/rule-page/page.js';

const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();
const note = (id: number, rule: string, day = id): Note => ({
  id,
  rule,
  applies: 'always',
  at: at(day),
  project: null,
  quote: rule,
});
const line = (n: number, text: string, from: number[] = []): Line => ({ n, text, project: null, from });
const paged = (lines: Line[], notes: Note[] = []): RulePage => ({
  version: 1,
  readTo: null,
  nextId: 100,
  notes,
  page: { builtAt: at(1), joinedTo: null, lines },
  dropped: [],
});
const many = (count: number): Line[] =>
  Array.from({ length: count }, (_, i) =>
    line(i, `Rule ${i}: keep each report short, plain and free of words that add nothing to it.`),
  );

describe('a full page', () => {
  it('is full when the session start cannot show all its lines', () => {
    expect([isFull([]), isFull(many(20)), isFull(many(150))]).toEqual([false, false, true]);
  });

  it('is not full for a line that may not print', () => {
    expect(isFull([line(1, 'Use tabs.'), line(2, '   ')])).toBe(false);
  });

  it.each<[string, RulePage['joinTry'], boolean]>([
    ['with no join yet', undefined, true],
    ['9 notes after a join', { nextId: 91 }, false],
    ['10 notes after a join', { nextId: 90 }, true],
    ['after a failed join of today', { nextId: 100, day: '2026-02-02' }, false],
    ['after a failed join of an older day', { nextId: 100, day: '2026-02-01' }, true],
  ])('%s: a join is due or not', (_name, joinTry, due) => {
    expect(joinDue({ ...paged([]), joinTry }, '2026-02-02')).toBe(due);
  });
});

describe('a line with no note', () => {
  it('no join for a page with a line that has no note', () => {
    const lines = [line(1, 'Use tabs.', [1]), line(2, 'Use spaces.')];
    expect(joinDue(paged(lines, [note(1, 'Use tabs.')]), '2026-02-02')).toBe(false);
  });
});

describe('the notes of a join', () => {
  const seen = (lines: Line[], notes: Note[]): number[] => notesToJoin(paged(lines, notes)).map((n) => n.id);

  it('leaves out a replaced note of a line and a note that no line cites', () => {
    const notes = [note(1, 'Use tabs.'), note(2, 'Use spaces.'), note(3, 'Use semicolons.')];
    expect(seen([line(1, 'Use spaces.', [1, 2])], notes)).toEqual([2]);
  });

  it('keeps all notes of a line that has no note with its words', () => {
    const notes = [note(1, 'Use tabs.'), note(2, 'Indent by 4.')];
    expect(seen([line(1, 'Use tabs, indented by 4.', [1, 2])], notes)).toEqual([1, 2]);
  });

  it('keeps a note that is newer than the note with the words of the line', () => {
    const notes = [note(1, 'Use tabs.'), note(2, 'Indent by 4.')];
    expect(seen([line(1, 'Use tabs.', [1, 2])], notes)).toEqual([1, 2]);
  });

  it('takes the newest of two notes with the words of the line', () => {
    const notes = [note(1, 'Use tabs.', 9), note(2, 'Use tabs.', 3)];
    expect(seen([line(1, 'Use tabs.', [1, 2])], notes)).toEqual([1]);
  });

  it('keeps a note that a second line cites', () => {
    const notes = [note(1, 'Use tabs.'), note(2, 'Use spaces.')];
    expect(seen([line(1, 'Use spaces.', [1, 2]), line(2, 'Indent each file.', [1])], notes)).toEqual([1, 2]);
  });

  it('leaves out a note of two lines when both stand in newer words', () => {
    const notes = [note(1, 'Use tabs.'), note(2, 'Use spaces.'), note(3, 'Indent each file.')];
    const lines = [line(1, 'Use spaces.', [1, 2]), line(2, 'Indent each file.', [1, 3])];
    expect(seen(lines, notes)).toEqual([2, 3]);
  });
});

describe('a join that would lose a note', () => {
  const join = '[{"rule": "Use tabs.", "from": [1], "project": null}]';
  const build = async (check: string, whole?: true) => {
    const answers: Llm = {
      send: async ({ prompt }) => ({ ok: true, text: prompt.startsWith("Below is one user's page") ? check : join }),
    };
    const saved: RulePage[] = [];
    const input: BuildInput = {
      page: {
        ...paged([], [note(1, 'Use tabs.'), note(2, 'Use spaces.')]),
        page: null,
        dropped: [{ text: 'Use spaces.', at: at(20) }],
      },
      messages: [],
      read: answers,
      join: answers,
      save: (page) => void saved.push(page),
      say: () => {},
      now: at(30),
      ...(whole && { whole }),
    };
    return { result: await buildRulePage(input), saved };
  };

  it.each([
    ['a note with no answer', '[{"notes": [1], "line": 1}]'],
    ['a refused note', '[{"notes": [1], "line": 1}, {"notes": [2], "new": "Use spaces."}]'],
  ])('stops on %s and saves nothing, and a typed build ends as before', async (_name, check) => {
    const stopped = await build(check, true);
    expect([stopped.result.kind, stopped.saved]).toEqual(['stopped', []]);
    expect(stopped.result).toMatchObject({ cause: 'the join left 1 of the notes with no line' });
    const typed = await build(check);
    expect([typed.result.kind, typed.saved.length]).toEqual(['done', 1]);
  });
});
