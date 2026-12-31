// A session file may write one time in more than one ISO form. The history compares, sorts and saves times as
// text, so it holds each one in the same form.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLines, partsOf } from '../../src/domain/rule-page/page.js';
import { typedHistory } from '../../src/surface/capture/typed-history.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

let fake: FakeHomeHandle;

beforeEach(() => {
  fake = withFakeHome('hippo-history-times-');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.stubEnv('HIPPO_HOME', path.join(fake.home, '.hippo'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fake.cleanup();
});

/** One moment written as ISO 8601 allows it: with or without thousandths, in UTC or with an offset. */
const FORMS = [
  (ms: number) => new Date(ms).toISOString(),
  (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z'),
  (ms: number) => new Date(ms).toISOString().replace('Z', '000Z'),
  (ms: number) => new Date(ms + 2 * 3_600_000).toISOString().replace('Z', '+02:00'),
  (ms: number) => new Date(ms - 5 * 3_600_000).toISOString().replace('Z', '-05:00'),
] as const;
const START = Date.parse('2026-12-01T10:00:00.000Z');
const STEP_MS = 400;

type Said = readonly [step: number, form: number, file: string];

/** Writes each typed line into its session file; the text names its place in `said`. */
function write(said: readonly Said[], cwd: string = fake.home): void {
  const folder = path.join(fake.home, '.claude', 'projects', 'p');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  said.forEach(([step, form, file], i) => {
    const line = {
      type: 'user',
      timestamp: FORMS[form]!(START + step * STEP_MS),
      sessionId: file,
      cwd,
      message: { role: 'user', content: `words ${i}` },
    };
    fs.appendFileSync(path.join(folder, `${file}.jsonl`), `${JSON.stringify(line)}\n`);
  });
}

const said = arr(
  map(both(int(0, 8), both(int(0, FORMS.length - 1), pick(['a', 'b', 'c']))), ([s, [f, n]]): Said => [s, f, n]),
  1,
  14,
);
const indexOf = (text: string): number => Number(text.split(' ')[1]);

describe('the typed history of session files that write times in several forms', () => {
  it('is in the order of the clock, one form for each time, and one time shares a part', async () => {
    await forAll(5, 60, said, async (drawn) => {
      write(drawn);
      const { messages } = await typedHistory(null);
      const steps = messages.map((m) => drawn[indexOf(m.text)]![0]);
      expect(steps).toEqual([...steps].sort((a, b) => a - b));
      expect(messages.map((m) => m.at)).toEqual(steps.map((step) => FORMS[0](START + step * STEP_MS)));
      const partOf = partsOf(messages).flatMap((part, i) => part.map((m) => [m.at, i] as const));
      expect(new Map(partOf).size).toBe(new Set(partOf.map(([at, i]) => `${at} ${i}`)).size);
    });
  });

  it('keeps two lines of one time in the order the files were read', async () => {
    await forAll(6, 60, said, async (drawn) => {
      write(drawn);
      const fileOrder = fs
        .readdirSync(path.join(fake.home, '.claude', 'projects', 'p'))
        .map((f) => path.basename(f, '.jsonl'));
      const read = fileOrder.flatMap((file) => drawn.flatMap((line, i) => (line[2] === file ? [i] : [])));
      const want = [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((step) => read.filter((i) => drawn[i]![0] === step));
      const { messages } = await typedHistory(null);
      expect(messages.map((m) => indexOf(m.text))).toEqual(want);
    });
  });

  it.each(FORMS.map((form, i) => [i, form] as const))(
    'reads what came after a mark written in form %i, and nothing twice',
    async (_i, form) => {
      write([
        [1, 0, 'a'],
        [2, 1, 'a'],
        [3, 2, 'a'],
        [4, 3, 'a'],
        [5, 4, 'a'],
      ]);
      const { messages } = await typedHistory(form(START + 3 * STEP_MS));
      expect(messages.map((m) => indexOf(m.text))).toEqual([3, 4]);
    },
  );

  it.each(FORMS.map((form, i) => [i, form] as const))(
    "reads what came after a deleted folder's mark written in form %i",
    async (_i, form) => {
      write(
        [1, 2, 3, 4, 5].map((step, i): Said => [step, i, 'a']),
        path.join(fake.home, 'gone'),
      );
      const [folder] = (await typedHistory(null, { deletedFolders: true })).folders;
      const read = { [folder!]: form(START + 3 * STEP_MS) };
      const marks = () => ({ deletedRead: read });
      const { messages } = await typedHistory(null, { deletedFolders: true, marks });
      expect(messages.map((m) => indexOf(m.text))).toEqual([3, 4]);
    },
  );
});

describe('the parts of messages whose times have several forms', () => {
  it('are in the order of the clock, and one time stays in one part', async () => {
    const sized = arr(both(int(0, 8), both(int(0, FORMS.length - 1), int(2600, 3300))), 20, 60);
    await forAll(20261228, 60, sized, (drawn) => {
      const messages = drawn.map(([step, [form, length]], i) => ({
        at: FORMS[form]!(START + step * STEP_MS),
        session: 's1',
        project: null,
        text: `${i} `.padEnd(length, 'cedar '),
      }));
      const parts = partsOf(messages).map((part) => part.map((m) => Date.parse(m.at)));
      const read = parts.flat();
      expect(read).toHaveLength(drawn.length);
      expect(read).toEqual([...read].sort((a, b) => a - b));
      const inParts = parts.flatMap((part) => [...new Set(part)]);
      expect(inParts).toHaveLength(new Set(read).size);
    });
  });

  it('let a later note bring back a line that was taken off, in any form', () => {
    const note = { id: 1, rule: 'Keep it.', applies: 'always', project: null, quote: 'keep it' };
    const answer = JSON.stringify([{ rule: 'Keep it.', from: [1], project: null }]);
    const lines = (noted: string, off: string) =>
      parseLines(answer, [{ ...note, at: noted }], [{ text: 'Keep it.', at: off }]);
    expect(lines('2026-12-01T10:00:00Z', '2026-12-01T10:00:00.400Z')).toEqual([]);
    expect(lines('2026-12-01T10:00:00.400Z', '2026-12-01T10:00:00Z')).toHaveLength(1);
  });
});
