// Recall shows a long note by its best pieces: what a piece holds, how the reader sees the cut, and which notes stay whole.
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { retrieve } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { RecallJsonRow } from '../../src/api/recall/rows.js';
import { showPieces } from '../../src/domain/search/note-pieces.js';
import { toolRecallText } from '../../src/surface/mcp/tool-recall.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { rowsOf } from '../_helpers/recall-golden-seed.js';
import { loadAllEntries, pushGoal } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const ON = { keySentences: { enabled: true }, embeddings: { enabled: false } };
const OFF = { embeddings: { enabled: false } };
const ID = 'mem_abc';
const QUESTION = 'which valve does the Alder pump need';
const KEY = 'The Alder pump needs the brass valve.';
const BEFORE = 'Birch opened the housing first.';
const AFTER = 'The steel one leaks after a week.';

/** `chars` or more of plain sentences that no question asks about. */
const filler = (chars: number, topic = 'garden'): string =>
  Array.from({ length: Math.ceil(chars / 34) }, (_, n) => `Row ${n} of our ${topic} plan is still open.`).join(' ');

const long = (middle: string, topic?: string) => `${filler(1500, topic)} ${middle} ${filler(1500, topic)}`;

const shown = (content: string, query = QUESTION, budget = 400): string =>
  showPieces([{ id: ID, content }], query, budget)[0].pieces?.text ?? content;

describe('the pieces of one note', () => {
  it('are the best sentence with one on each side, a mark at each cut and the way to the whole note', () => {
    const note = long(`${BEFORE} ${KEY} ${AFTER}`);
    const closing = `[pieces of a note of ${note.length} characters; all of it: hippo inspect ${ID}]`;
    // Room for one pick alone, so the two beside it came with it.
    expect(shown(note, QUESTION, 97)).toBe(`[...]\n${BEFORE} ${KEY} ${AFTER}\n[...]\n${closing}`);
  });

  it('start above 1,200 characters', () => {
    const note = (length: number) => `${KEY} ${filler(1500)}`.slice(0, length);
    expect(shown(note(1200))).toBe(note(1200));
    expect(shown(note(1201))).toContain('[pieces of a note of 1201 characters;');
  });

  const BROKEN = [
    'The Alder pump needs the brass valve, since a steel one is no',
    'good on cold days and then lets water run into our back room',
    'beside our store, where Cedar keeps boxes of paper from last',
    'year and where nobody looks before a week is over, not once,',
    'and so it must never go in.',
  ].join('\n');
  const FENCE = '```';
  const codeLines = Array.from({ length: 60 }, (_, n) => `const row${n} = readRow(${n});`);
  codeLines[30] = 'const valve = alderPump.brassValve();';
  const code = [`${FENCE}ts`, ...codeLines, FENCE].join('\n');
  const tableRows = Array.from({ length: 120 }, (_, n) => `| part ${n} | shelf ${n} |`);
  tableRows[90] = '| Alder pump valve | shelf brass |';
  const table = ['| Part | Place |', '| --- | --- |', ...tableRows].join('\n');
  const items = Array.from({ length: 40 }, (_, n) => `- move box ${n} to another room now`);
  items[30] = '- open an Alder pump valve';
  const nested = ['- on a Friday:', ...items.map((item) => `  ${item}`)].join('\n');

  it.each([
    [
      'a list item with the line that leads its list in',
      ['Never handle these:', ...items].join('\n'),
      'Never handle these:\n[...]\n- move box 28 to another room now\n- move box 29',
    ],
    [
      'an item two lists deep with the line of its own list',
      `Never handle these:\n${nested}`,
      '[...]\n- on a Friday:\n[...]\n  - move box 28',
    ],
    ['lines of a long code block between its own fences', code, `[...]\n${FENCE}\nconst row`],
    ['rows of a long table under its head', table, '[...]\n| Part | Place |\n| --- | --- |\n| part 6'],
    ['a sentence that a line width broke, whole', `${filler(1300)}\n${BROKEN}`, BROKEN],
    [
      'a Japanese sentence, which has no space after its full stop',
      `${'\u5ead\u306e\u8a08\u753b\u306f\u307e\u3060\u7d42\u308f\u3089\u306a\u3044\u3002'.repeat(120)}\u30dd\u30f3\u30d7Alder\u306b\u306f\u771f\u936e\u306e\u5f01\u304c\u8981\u308b\u3002`,
      `[...]\n${'\u5ead\u306e\u8a08\u753b\u306f\u307e\u3060\u7d42\u308f\u3089\u306a\u3044\u3002'.repeat(2)}\u30dd\u30f3\u30d7Alder\u306b\u306f\u771f\u936e\u306e\u5f01\u304c\u8981\u308b\u3002\n[pieces`,
    ],
  ])('hold %s', (_name, note, expected) => {
    const text = shown(note, QUESTION, 200);
    expect(text).toContain(expected);
    expect(text).toContain('[pieces of a note of');
    expect(text.split(FENCE).length % 2).toBe(1);
  });

  const boxes = Array.from({ length: 40 }, (_, n) => `move box ${n} to another room now`);
  boxes[30] = 'open an Alder pump valve';
  const list = boxes.map((box) => `- ${box}`).join('\n');
  const indented = (text: string) => text.replace(/^(?=.)/gm, '   ');
  const REASON = 'Birch did two of them in May and we lost the orders of two whole days. '.repeat(3);
  const NUMBERS = boxes.map((box, n) => `${n}. ${box}.`);
  it.each([
    [
      'an outer item',
      `- Fine here\n${indented(list.replace('valve', 'rest'))}\n- Banned here\n${indented(list)}`,
      '- Banned here\n[...]\n   - move box 2',
    ],
    [
      'an outer item of a quote',
      `> - Banned here\n${list.replace(/^/gm, '>   ')}`,
      '> - Banned here\n[...]\n>   - move box 2',
    ],
    [
      'a line in bold over a later list',
      `Fine:\n- one\n\n**Forbidden here**\n${list}`,
      '**Forbidden here**\n[...]\n- move box 2',
    ],
    ['a line with no colon, past a blank line', `Forbidden here.\n\n${list}`, 'Forbidden here.\n[...]\n- '],
    [
      'a line over a list under a later heading',
      `Fine:\n- one\n## Cleanup\nForbidden here\n${list}`,
      'Forbidden here\n[...]\n- move box 2',
    ],
    [
      'the line over an item that comes after an inner list',
      `Never do these:\n${list.replace('open an Alder', 'x\n  - one\n  - two\n  - three\n  - open an Alder')}`,
      'valve\n[... a new part]\nNever do these:\n[...]\n- move box 31',
    ],
    [
      'the whole item over an inner list when a width broke it',
      `- Never run any of the next commands on the live server or on\n  the copy of it:\n${list.replace(/^/gm, '  ')}`,
      '- Never run any of the next commands on the live server or on\n  the copy of it:\n[...]\n  - move box 2',
    ],
    [
      'the second line of an item that leads an inner list',
      `- Fine in May\n  but forbidden now:\n${list.replace(/^/gm, '  ')}`,
      '  but forbidden now:\n[...]\n  - move box 2',
    ],
    ['the line over a code block', `Never run this:\n${code}`, `Never run this:\n[...]\n${FENCE}\nconst row`],
    [
      'the line over a quoted list',
      `> Never do these:\n${list.replace(/^/gm, '> ')}`,
      '> Never do these:\n[...]\n> - ',
    ],
    [
      'the number of an item and the items beside it',
      `Never do these:\n${NUMBERS.join('\n')}`,
      `Never do these:\n[...]\n${NUMBERS.slice(28, 32).join('\n')}\n`,
    ],
  ])('carry %s', (_name, note, expected) => {
    expect(shown(note, QUESTION, 160)).toContain(expected);
  });

  // The items are as long as a line that a width broke, and end with no mark.
  const steps = (part: string, mark = '-') =>
    Array.from({ length: 12 }, (_, n) => {
      const act = n === 5 ? 'use the Alder valve' : 'open box';
      return `${mark.replace('1', String(n + 1))} ${part}: ${act} ${n} for the people of the back office`;
    });
  const PARTS = ['Not allowed', 'Allowed', 'Never allowed', 'Fine', 'Forbidden'];
  /** The items of `text` that stand under the line of another part, and how many stand under their own. */
  const itemsOf = (text: string) => {
    const wrong: string[] = [];
    let named = 0;
    let last = '';
    const items = new Set<string>();
    for (const line of text.split('\n')) {
      const item = /(\w+(?: \w+)?): (?:use|open)/.exec(line)?.[1];
      const over = line.replace(/^[^A-Z]+/, '');
      if (item) {
        if ((last && !last.startsWith(item)) || items.has(line)) wrong.push(`${last} / ${line}`);
        else if (last) named++;
        items.add(line);
      } else if (line === '[... a new part]') last = '';
      else if (PARTS.some((part) => over.startsWith(part))) last = over;
    }
    return { wrong, named };
  };
  it.each<[string, (part: string) => string, string[]]>([
    ['a line with a colon', (part) => `${part}:`, ['-', '1.', '+', '  -', '    1)', '|']],
    ['a heading', (part) => `## ${part}`, ['-', '1.', '+', '  -', '    1)', '|']],
    ['a line in bold', (part) => `\n**${part}**\n`, ['-', '1.', '+', '  -', '    1)', '|']],
    ['a line without a colon', (part) => `${part} on the live server and in the back office`, ['|']],
    ['a line and a blank one', (part) => `\n${part} on the live server.\n`, ['|']],
    ['a heading with an underline', (part) => `${part}\n${'-'.repeat(part.length)}`, []],
    ['a line in the middle of the page', (part) => `              ${part}:`, []],
    ['a line with one blank before it', (part) => ` ${part}:`, ['  -']],
    ['a quoted question', (part) => `> ${part}:`, ['> -']],
    ['a numbered line', (part) => `1) ${part}:`, ['  -', '    1)']],
    ['a bullet', (part) => `* ${part}`, ['  -', '    1)']],
  ])('name the right one of five lists, or none, each under %s', (_name, over, clear) => {
    for (const mark of ['-', '1.', '+', '  -', '    1)', '> -', '|']) {
      const note = PARTS.map((part) => [over(part), ...steps(part, mark)].join('\n')).join('\n');
      for (const whole of [note, indented(note)]) {
        for (const budget of [500, 320]) {
          const { wrong, named } = itemsOf(shown(whole, QUESTION, budget));
          expect([mark, wrong]).toEqual([mark, []]);
          if (clear.includes(mark)) expect([mark, named]).not.toEqual([mark, 0]);
        }
      }
    }
  });

  it.each([
    ['a code block', `Never run this:\n${FENCE}\npurge\n${FENCE}\n\n`],
    ['a line between two parts', 'Never do this.\n\n---\n\n'],
    ['a line of stars between two parts', 'Never do this:\n- one\n- - -\n'],
    ['a list set in deeper', 'Never do this:\n  - one\n'],
    [
      'a sentence under an item of another kind',
      'Never do this:\n* one\n  Birch has the key\n* two\n  Cedar has one\n',
    ],
    ['a table', '| Never | here |\n\n'],
    ['an item of another kind', 'Never do this:\n* one\n'],
    ['a line with a colon in the same list', `Never do these:\n- one\n- Fine at any time:\n`],
  ])('say that a new part starts for a list after %s', (_name, before) => {
    expect(shown(`${before}${list}`, QUESTION, 110)).toContain('[... a new part]\n- move box 2');
  });

  // Each item has a line under it, so the line over it is not always the one over its part.
  it.each<[string, (part: string) => string]>([
    ['a line with a colon', (part) => `${part}:`],
    ['a line and a blank one', (part) => `\n${part} on the live server\n`],
    ['a heading', (part) => `## ${part}`],
    ['a bullet in the same list', (part) => `- **${part}**:`],
    ['a bullet of another kind', (part) => `* ${part}`],
  ])('leave no item under the line of another part, each under %s', (_name, over) => {
    for (const under of [
      '',
      '\n  - twice',
      '\n  Birch has the key',
      '\n  and then close it',
      '\n\n  Birch has the key\n',
    ]) {
      for (const budget of [130, 200, 300, 500]) {
        const blocks = PARTS.map((part) => [over(part), ...steps(part).map((item) => item + under)].join('\n'));
        expect(itemsOf(shown(blocks.join('\n'), QUESTION, budget)).wrong).toEqual([]);
      }
    }
  });

  it.each(['- ', '* ', '1. ', '- [ ] ', '1.\t'])(
    'never take a line under one item of a "%s" list for the line over the next ones',
    (mark) => {
      const further = [
        'Birch may do this.',
        'birch may do this.',
        '2 people may do this.',
        '`purge` may do this.',
        'this may be done:',
        '> Birch may do this.',
        '> Birch may do this:',
        '>Birch may do this:',
      ];
      for (const pad of ['', '  ', '   ', '      ', '\t', '\t\t']) {
        const code = [`${pad}${FENCE}`, `${pad}purge`, `${pad}${FENCE}`];
        for (const line of further.map((text) => pad + text)) {
          // A flush line with a colon can be a new title, unless the number goes on.
          if (/^\w.*:$/.test(line) && !mark.startsWith('1')) continue;
          for (const under of [[line], ['', line], ['', line, ''], [...code, line], [line, ...code]]) {
            const items = ['wait for Birch', ...boxes].map((box, n) => mark.replace('1', String(n + 1)) + box);
            const note = ['Never do these:', items[0], ...under, ...items.slice(1)].join('\n');
            expect(shown(note, QUESTION, 110)).toMatch(/^\[\.{3}(?:\]\nNever do these:\n\[\.{3}\]| a new part\])\n/);
          }
        }
      }
    },
  );

  it('say that a new part starts under a line that leads nothing, and for a sentence under another heading', () => {
    const inner = `Never do these:\n- wait\n  What the Alder valve needs:\n${list.replace('valve', 'rest')}`;
    expect(shown(inner, QUESTION, 90)).toContain('What the Alder valve needs:\n[... a new part]\n- move box 0');
    for (const title of [
      '## Not allowed',
      'Not allowed\n-----------',
      '**Not allowed.** Birch said so.',
      'None of this is allowed on any of our servers:',
      '\n---',
    ]) {
      const headed = `## Fine\n${BEFORE} ${filler(900)}\n${title}\n${filler(900)} ${KEY}`;
      const text = shown(headed, 'Birch housing brass valve', 150);
      expect(text).toContain(BEFORE);
      expect(text).toMatch(/\[\.{3} a new part\]\n[^#[]*brass valve/);
    }
  });

  it.each([
    ['a heading', (title: string) => `## ${title}\n`],
    ['a heading in a quote', (title: string) => `> ## ${title}\n`],
    ['a line with a line under it', (title: string) => `${title}\n=======\n`],
    ['a question with a line under it', (title: string) => `${title}?\n-------\n`],
    ['a short line alone', (title: string) => `${title}\n\n`],
    ['a line in stars alone', (title: string) => `*${title}*\n\n`],
    ['a name with a date before it', (title: string) => `[12/03/2026, 10:41] ${title}: yes. `],
    ['a name and a time on a line', (title: string) => `${title}  10:41 AM\n`],
    ['an item with a title in bold', (title: string) => `- **${title}:** `],
    ['a question alone', (title: string) => `${title}?\n\n`],
    ['a title right over its text', (title: string) => `${title}\n`],
    ['a name over what was said', (title: string) => `${title}: yes. `],
    ['a title in bold after a sign', (title: string) => `\u274c **${title}**\n`],
    ['a title in bold on its line', (title: string) => `**${title}.** `],
  ])('let no older title stand over a sentence under another one, each %s', (_name, over) => {
    const parts = ['Fine on a Friday', 'Never on a Friday', 'Fine in May', 'Never in May'];
    const step = (n: number) => `Open the Alder pump ${n}. ${filler(300)}`;
    const near = parts.map((part, n) => over(part) + step(n)).join('\n\n');
    const far = parts.map((part, n) => `${over(part)}${filler(120)} ${step(n)}`).join('\n\n');
    for (let budget = 100; budget < 400; budget += 5) {
      let last = '';
      const note = budget % 2 ? near : far;
      for (const line of shown(note, 'Friday: who can open the Alder pump', budget).split('\n')) {
        const title = parts.find((part) => line.includes(part));
        const item = /Alder pump (\d)/.exec(line)?.[1];
        if (title) last = title;
        else if (line === '[... a new part]') last = '';
        if (item && last) expect([budget, last]).toEqual([budget, parts[Number(item)]]);
      }
    }
  });

  it.each(['\n', '\r\n'])('show a sentence of an item whole when a width broke it, with %j at each end', (end) => {
    const item = [
      '- Never do any of the next things while the import of',
      '  Birch is open, as it holds a lock on all of the many',
      '  "Cedar" tables for the whole night, so do not try to',
      '  `restart the primary` by hand.',
    ].join(end);
    const text = shown(
      `${filler(900)}${end}${item}${end}- Ask first.${end}${end}${filler(900)}`,
      'restart primary',
      120,
    );
    expect(text).toContain(item);
  });

  it('let no sentence of one item seem to be of another', () => {
    const items = ['one table', 'one file', 'one row'].map((name, n) => {
      const rest = Array.from({ length: 6 }, (_, k) => `The Alder pump test ${n}${k} ran for a while.`).join(' ');
      return `- **Option ${n} (${name} per shop):** ${rest}`;
    });
    const note = `Ways to store it:\n${items.join('\n')}\n\n${filler(900)}`;
    for (const question of ['Option one table Alder test 03', 'Option row test 15 24', 'pump test 05 12']) {
      for (let budget = 90; budget < 400; budget += 5) {
        let item = '';
        for (const line of shown(note, question, budget).split('\n')) {
          if (line === '[... a new part]' || line.endsWith(':')) item = '';
          const here = [...line.matchAll(/Option (\d)|test (\d)/g)].map((found) => found[1] ?? found[2]);
          if (item && here.length > 0 && !line.startsWith('- ')) expect([budget, here[0]]).toEqual([budget, item]);
          item = here.at(-1) ?? item;
        }
      }
    }
  });

  it('show all of a paragraph of normal length over a list', () => {
    const over = `The steps are long. Never do one of these. ${REASON}The steps are:`;
    expect(shown(`${over}\n${list}`, QUESTION, 220)).toContain(`${over}\n[...]\n- move`);
  });

  it.each([
    [
      'its last whole sentences',
      REASON.repeat(4),
      'Never run the steps below while an import runs, Cedar said so. They are:',
    ],
    [
      'its last lines in a chat with no end marks',
      'the import ran last night and it is open\n'.repeat(12),
      'never do these:',
    ],
  ])('show of a longer line over a list %s', (_, before, said) => {
    const text = shown(`${filler(600)}\n\n${before}${said}\n${list}`, QUESTION, 200);
    expect(text).toMatch(/^\[\.{3}\]\n(?:Birch did|the import)/);
    expect(text).toContain(`${said}\n[...]\n- move`);
  });

  it('show no part of a sentence over a list that is too long to show', () => {
    const text = shown(`${filler(600)}\n\nNever ${'and '.repeat(120)} run these:\n${list}`, QUESTION, 110);
    expect(text).not.toContain('run these');
    expect(text).toMatch(/^\[\.{3} a new part\]\n- /);
  });

  it('show only the last line over a list when the line before it is at its end', () => {
    const before = 'The people of the back office asked for this.';
    const note = `${filler(600)}\n\n${before}\nNever do these:\n${list}`;
    expect(shown(note, QUESTION, 110)).toMatch(/\]\nNever do these:\n\[/);
    expect(shown(note, QUESTION, 110)).not.toContain(before);
  });

  it('end a block that Slack closes at the end of a line of code', () => {
    const slack = (code: string) => `Never run these:\n${FENCE}DROP TABLE ${code};\nDELETE FROM ${code};${FENCE}`;
    const note = `${slack('orders')}\n${filler(900)}\n${KEY} Do it at any time.\n${filler(300)}\n${slack('shops')}`;
    const text = shown(note, QUESTION, 200);
    expect(text).toContain(KEY);
    expect(text).not.toMatch(/Never|DROP/);
  });

  it('repeat over a part of a block its fence and not the code beside it', () => {
    const block = `${FENCE}production:\n${codeLines.join('\n')}\n${FENCE}`;
    expect(shown(block, QUESTION, 200)).toMatch(/^\[\.{3}\]\n`{3}\nconst/);
  });

  it.each([
    ['opens behind a text', `The log says: ${FENCE}\nError: lock\n${FENCE}`],
    ['closes before a text', `${FENCE}Error: lock\nat run${FENCE} is what the log says.`],
    ['opens and closes on lines of its own', `${FENCE}sh\nrun it\n${FENCE}`],
  ])('leave no item under the line of another list when a block before them %s', (_name, block) => {
    const items = (name: string, at: number) => boxes.map((box, n) => `- ${name} ${n} ${n === at ? KEY : box}`);
    const parts = ['Fine:', ...items('fine', 1), 'Forbidden:', ...items('forbidden', 28)].join('\n');
    const note = `${block}\n${parts}\n${FENCE}sh\nrun it\n${FENCE}\n${filler(600)}`;
    for (let budget = 60; budget < 500; budget += 10) {
      let over = '';
      for (const line of shown(note, QUESTION, budget).split('\n')) {
        if (line === '[... a new part]') over = '';
        over = /^(\w+):$/.exec(line)?.[1].toLowerCase() ?? over;
        const item = /^- (\w+)/.exec(line)?.[1];
        if (over && item) expect([budget, item]).toEqual([budget, over]);
      }
    }
  });

  it('take the text after a fence that nothing closes for no code', () => {
    const note = `Never run this:\n${FENCE}sh\nrun it\n\n${filler(1200)}\n\n${KEY}`;
    expect(shown(note, QUESTION, 200)).not.toContain('Never');
  });

  it('see a title right under the second line of an item', () => {
    const items = boxes.map((box) => `- ${box}\n  as the people of the back office asked for it`).slice(20, 34);
    const note = `Fine on live\n${items.slice(0, 7).join('\n')}\nNever on live\n${items.slice(7).join('\n')}\n\n${filler(600)}`;
    for (let budget = 90; budget < 260; budget += 10) {
      const [over] = shown(note, QUESTION, budget).split('- open an Alder');
      expect(over).toMatch(/Never on live|a new part\](?![^]*Fine on live)/);
    }
  });

  it('start a new part where the numbers of a list start again', () => {
    const steps = (say: string) =>
      boxes
        .slice(0, 14)
        .map((box, n) => `${n + 1}. ${say} ${box}`)
        .join('\n');
    const note = `The steps:\n1. Fine on live\n${steps('do')}\n2. Never on live\n${steps('no')}\n15. ${KEY}\n${filler(400)}`;
    expect(shown(note, `fine ${QUESTION}`, 150)).toMatch(/Fine on live[^]*\n\[\.{3} a new part\]\n\d+\. no/);
    const same = `Never do these:\n${boxes.map((box) => `1. ${box}`).join('\n')}`;
    expect(shown(same, QUESTION, 110)).toContain('Never do these:\n[...]\n1. move box');
  });

  it('take no quoted line for a part of the item over it', () => {
    const steps = Array.from({ length: 18 }, (_, n) => `${n + 1}. wait for the people of the back office and shop`);
    const note = `Allowed:\n${steps.slice(0, 9).join('\n')}\n> Never do these?\n${steps.slice(9).join('\n')}\n19. ${KEY}\n${filler(900)}`;
    expect(shown(note, QUESTION, 110)).not.toContain('Allowed:');
  });

  it.each(['Alder: ', '\u25e6 '])('show only whole lines of a text with no end marks, each after "%s"', (start) => {
    const says = [
      'use the blue queue for each order',
      'do not promise the brass valve to a customer',
      'lock the back door in the evening',
    ];
    const lines = Array.from({ length: 40 }, (_, n) => `${start}${says[n % 3]} before day ${n}`);
    for (let budget = 90; budget < 400; budget += 10) {
      const text = shown(lines.join('\n'), 'brass valve day 7 day 22', budget).split('\n');
      expect(text.filter((line) => !line.startsWith('[') && !lines.includes(line))).toEqual([]);
    }
  });

  it('let no words of one person stand under the name of another in a chat with no end marks', () => {
    const say = [
      'ok. I have the key of the store',
      'sure. The brass valve is fine, order it',
      'thanks. My train stood for an hour',
    ];
    const names = ['Alder', 'Birch', 'Cedar'];
    const turns = Array.from({ length: 30 }, (_, n) => `${names[(n * 7) % 3]}: ${say[n % 3]} ${n}w`);
    for (let budget = 90; budget < 400; budget += 5) {
      let name = '';
      for (const line of shown(turns.join('\n'), 'brass valve 7w 15w 22w', budget).split('\n')) {
        if (line === '[... a new part]') name = '';
        name = /^(\w+): /.exec(line)?.[1] ?? name;
        const turn = /(\d+)w$/.exec(line)?.[1];
        if (name && turn) expect([budget, turns[Number(turn)].split(':')[0]]).toEqual([budget, name]);
      }
    }
  });

  it('mark a cut in one paragraph, or between the items of one list, with the plain mark', () => {
    const far = (gap: string) => `${filler(900)}\n\n${KEY}${gap}Cedar has the brass valve.`;
    const inOne = shown(far(` ${filler(300)} `), QUESTION, 200);
    expect(inOne).toMatch(/\nThe Alder pump[^\n]*\n\[\.{3}\]\n[^\n]*Cedar has/);
    const apart = shown(far(`\n\n${'It rains today.\n\n'.repeat(20)}`), QUESTION, 200);
    expect(apart).toMatch(/\n\[\.{3} a new part\]\n(?:It rains today\.\n\n)+Cedar has/);
    const block = [
      codeLines[30],
      ...Array.from({ length: 90 }, (_, n) => `const row${n} = readRow(${n});`),
      codeLines[30],
    ];
    const cut = shown(`${FENCE}ts\n${block.join('\n')}\n${FENCE}`, QUESTION, 440);
    expect(cut).toContain(`;\n${FENCE}\n[... a new part]\n${FENCE}\nconst row`);
    const items = `Parts:\n- ${KEY}\n${'- wait an hour\n'.repeat(30)}- Cedar has the brass valve.\n\n${filler(900)}`;
    expect(shown(items, QUESTION, 200)).toMatch(/hour\n\[\.{3}\]\n(?:- wait an hour\n)+- Cedar has/);
  });

  it('keep the line over a list past an item that goes on, and past a line of a quote with no words', () => {
    const goesOn = boxes.map((box) => `- ${box}\n  and then close it again.`).join('\n');
    expect(shown(`Never do these:\n${goesOn}`, QUESTION, 90)).toContain('Never do these:\n[...]\n');
    const quoted = boxes.map((box) => `> - ${box}\n>`).join('\n');
    expect(shown(`> Never do these:\n${quoted}`, QUESTION, 90)).toContain('> Never do these:\n[...]\n> - ');
  });

  it('take no row of a table without a head for one, and no code in a sentence for a block', () => {
    expect(shown(tableRows.join('\n'), QUESTION, 200)).toMatch(/^\[\.{3}\]\n\| part [5-9]\d /);
    const inline = `${FENCE}purge${FENCE} is forbidden here.\n${filler(1500).replaceAll('. ', '.\n')}\n${KEY}\n${filler(200)}\n${code}`;
    expect(shown(inline, QUESTION, 90)).not.toContain(FENCE);
  });

  it.each(['-', '1.'])('know a code block that opens on a list item with "%s"', (mark) => {
    const text = shown(`${mark} ${code}\nNever do these:\n${list}\n${code}`, QUESTION, 200);
    expect(text.split(FENCE).length % 2).toBe(1);
    expect(text).toContain('Never do these:\n[...]\n- move box');
  });

  const SETTINGS = Array.from({ length: 18 }, (_, n) => `setting_of_the_old_shop_${n}: ${n}`);
  it.each([
    ['a code block', [`${FENCE}yaml`, ...SETTINGS, FENCE].join('\n'), 170],
    ['a table', SETTINGS.map((line) => `| ${line} | off |`).join('\n'), 170],
    ['a list', SETTINGS.map((line) => `- ${line}`).join('\n'), 170],
  ])('let no line stand over the text that comes after %s, cut out', (_name, block, budget) => {
    for (const over of ['Never do these on the live pump:\n', 'Never do these on the live pump']) {
      const note = `${over}\n${block}\n\nRow 1 is open. Row 2 is open.\n${KEY}\n${filler(900)}`;
      const text = shown(note, 'pump brass valve', budget);
      expect(text).toContain(over.trim());
      expect(text).toMatch(/\[\.{3} a new part\]\nRow [12] is open\./);
    }
  });

  it('show a line of many sentences whole over the first items too', () => {
    const over = 'Never do one of these here. Birch has the list. The steps are:';
    const steps = `- open an Alder pump valve\n${list}`;
    expect(shown(`${filler(900)}\n${over}\n${steps}`, QUESTION, 110)).toContain(over);
  });

  it('say that a new part starts once for a list that no line surely stands over', () => {
    const text = shown(`- one\nBirch has the key.\n- open an Alder pump valve\n${list}`, QUESTION, 110);
    expect(text.match(/a new part/g)).toHaveLength(1);
  });

  it('pass over a note of quote marks only', () => {
    const rows = [
      { id: 'mem_a', content: `${filler(1300)} ${KEY}` },
      { id: 'mem_b', content: '> > >' },
    ];
    expect(showPieces(rows, QUESTION, 200).map(({ at }) => at)).toEqual([0, 1]);
  });

  it('put no two lines side by side that are apart in the note, unless a mark stands between them', () => {
    const starts = ['- ', '- ', '- ', '  - ', '    - ', '1. ', '  ', '', '', '## ', '> - ', '| ', '```sh``` '];
    const ends = [':', '', '.', ' for the Alder pump', ' for the Alder valve'];
    let state = 7;
    const pick = <T>(from: readonly T[]): T => {
      state = (state * 48271) % 2147483647;
      return from[state % from.length];
    };
    for (let round = 0; round < 60; round++) {
      const lines = Array.from({ length: 60 }, (_, n) => `${pick(starts)}Row ${n} has a word of its own${pick(ends)}`);
      const parts = shown(lines.join('\n'), QUESTION, 300).split('\n');
      const places = parts.slice(0, -1).map((line) => lines.indexOf(line));
      places.forEach((at, i) => {
        if (i > 0 && at >= 0 && places[i - 1] >= 0) expect(at).toBe(places[i - 1] + 1);
        if (at < 0) expect(parts[i]).toMatch(/^\[\.{3}(?: a new part)?\]$/);
      });
    }
  });

  it('cut a line of very many sentences', () => {
    expect(shown(`${'Ok. '.repeat(150_000)}${KEY}`)).toContain(KEY);
  });

  it('cut a run with no space in it, and never through a character of two units', () => {
    const text = shown(`a${'\u{1f600}'.repeat(900)}`, 'pump', 200);
    expect(text.length).toBeLessThan(1200);
    expect(() => encodeURIComponent(text)).not.toThrow();
  });

  it('take no long time to fill a very large budget', () => {
    const note = Array.from({ length: 30_000 }, (_, n) => `The Alder pump ${n}.`).join(' ');
    expect(shown(`${note} ${filler(1500)}`, QUESTION, 1_000_000)).toContain('The Alder pump 29999.');
  });

  it.each(['"', '|', '| -', '`', '* ', '> ', '- ', '\n', '|\n', '- x:\n', '  ', '_'])(
    'take no long time over a long run of %j',
    (run) => {
      expect(shown(`${run.repeat(100_000)}\n${KEY}`)).toContain(KEY);
    },
  );

  it('show more than one place of a note when the question fits both', () => {
    const second = 'Cedar put the Alder pump valve on shelf nine.';
    const text = shown(`${long(KEY)} ${second} ${filler(900)}`);
    expect(text).toContain(KEY);
    expect(text).toContain(second);
  });

  it('leave a list without a long note as it is, and a very long one whole past the bound', () => {
    const rows = [KEY, AFTER].map((content, n) => ({ id: `mem_${n}`, content }));
    expect(showPieces(rows, QUESTION, 5)).toEqual([{ at: 0 }, { at: 1 }]);
    const huge = [filler(999_000), long(KEY)].map((content, n) => ({ id: `mem_${n}`, content }));
    expect(showPieces(huge, QUESTION, 1500).find(({ at }) => at === 1)?.pieces).toBeUndefined();
  });
});

describe('a recall over long notes', () => {
  const { apiCtx, writeEntry } = sessionPerTest();
  let base: string;
  let root: string;

  beforeEach(() => {
    vi.stubEnv('HIPPO_HOME', makeRoot('pieces-global'));
    ({ base, root } = makeStore('pieces', { config: ON }));
  });

  function seed(content: string, over: Partial<MemoryEntry> = {}, to = root): MemoryEntry {
    const row = { ...createMemory(content), ...over };
    writeEntry(to, row);
    return row;
  }
  const cli = (args: readonly string[], cwd = base) => runCliOut(['recall', QUESTION, ...args], { cwd });
  const cliRows = async (args: readonly string[] = []): Promise<RecallJsonRow[]> =>
    JSON.parse(await cli(['--budget', '1500', '--min-results', '0', '--json', ...args])).results;
  const tool = (budget = 1500) =>
    toolRecallText(apiCtx(root), {
      opts: { query: QUESTION, boost: {}, window: { includeContinuity: false }, filter: {} },
      budget,
      project: undefined,
    });

  const PARTS = ['brass', 'steel', 'copper', 'rubber', 'glass', 'zinc', 'tin', 'nylon', 'cork', 'lead', 'iron', 'wood'];
  const seedTwelve = () =>
    PARTS.map((part, n) => seed(long(`The Alder pump number ${n} needs the ${part} valve.`, `garden ${n}`)));

  it('shows the answers of more notes, the same ones on the command line, in the tool and over HTTP', async () => {
    seedTwelve();
    const rows = await cliRows();
    const best = (text: string) => PARTS.filter((part) => text.includes(`needs the ${part} valve.`));
    const cliBest = best(rows.map((row) => row.content).join('\n'));
    expect(cliBest.length).toBeGreaterThan(4);
    const inTool = await tool();
    const http = await retrieve(apiCtx(root), { query: QUESTION, window: { limit: 50 } });
    const overHttp = http.results.map((row) => row.content).join('\n');
    expect(best(inTool)).toEqual(expect.arrayContaining(cliBest));
    expect(best(overHttp)).toEqual(PARTS);
    for (const row of http.results) expect(row).toMatchObject({ wholeChars: expect.any(Number) });
    expect(http.tokens).toBeLessThan(4000 * 1.5);
    expect(rows[0]).toMatchObject({
      id: expect.any(String),
      tokens: expect.any(Number),
      whole_chars: expect.any(Number),
    });
    expect(rows[0].tokens).toBeLessThan(400);
  });

  it('keeps the whole text in the store and in hippo inspect', async () => {
    const note = seed(long(KEY));
    const printed = await cli(['--budget', '500']);
    expect(printed).toContain(`all of it: hippo inspect ${note.id}]`);
    expect(loadAllEntries(root, 'default').map((row) => row.content)).toEqual([note.content]);
    expect(await runCliOut(['inspect', note.id], { cwd: base })).toContain(note.content);
  });

  it('gives a short note its place among long ones', async () => {
    seed(`${BEFORE} ${KEY} ${AFTER} ${filler(700, 'store room')}`);
    for (let n = 0; n < 12; n++) seed(long(`The Alder pump ${n} is on shelf ${n}.`, `garden ${n}`));
    expect(await cli(['--budget', '1500', '--min-results', '0'])).toContain(KEY);
  });

  it('holds --limit, shows a copy once, and explains a match by the whole note', async () => {
    seedTwelve();
    const note = long(KEY, 'orchard');
    seed(note);
    seed(note);
    expect(await cliRows(['--limit', '2'])).toHaveLength(2);
    const rows = await cliRows(['--why']);
    expect(rows.filter((row) => row.content.includes(KEY))).toHaveLength(1);
    expect(rows.every((row) => row.reason?.includes('pump'))).toBe(true);
  });

  it('logs a goal only for the notes it shows', async () => {
    const goalName = 'pump-goal';
    await pushGoal(root, { sessionId: 'birch', tenantId: 'default', goalName });
    PARTS.forEach((part, n) => seed(long(`The Alder pump needs ${part} ${n}.`, `garden ${n}`), { tags: [goalName] }));
    const ids = (await cliRows(['--budget', '700', '--session-id', 'birch'])).map((row) => row.id);
    expect(ids.length).toBeLessThan(PARTS.length);
    const logged = ids.sort().map((id) => expect.objectContaining({ memory_id: id }));
    expect(rowsOf(root).goalRecallLog).toEqual(logged);
  });

  it('shows a merged note whole and hides the long note it holds', async () => {
    const source = long(KEY);
    seed(source);
    const merged = seed(`Two notes:\n\n- ${source}\n- ${AFTER}`, { source: 'consolidation' });
    const rows = await cliRows(['--budget', '4000']);
    expect(rows.map((row) => row.id)).toEqual([merged.id]);
    expect(rows[0].whole_chars).toBeUndefined();
  });

  it('keeps the frame around the pieces of a text from outside', async () => {
    seed(long(KEY), { tags: ['source:slack'] });
    const framed = /\u00ab[^\u00bb]*brass valve[^\u00bb]*hippo inspect[^\u00bb]*\u00bb/;
    expect(await cli(['--budget', '500'])).toMatch(framed);
    expect(await tool(500)).toMatch(framed);
  });

  it('prints the whole note with the switch off', async () => {
    const off = makeStore('pieces-off', { config: OFF });
    const note = seed(long(KEY), {}, off.root);
    const printed = await cli(['--json'], dirname(off.root));
    expect(JSON.parse(printed).results[0]).toMatchObject({ content: note.content });
    expect(printed).not.toContain('whole_chars');
  });
});
