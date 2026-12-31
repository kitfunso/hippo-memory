// `hippo import` of a made-up file: each note comes in whole and once, and a text that a person took out stays out.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryInvalidate, reject, supersede } from '../../src/api/index.js';
import { isSuperseded } from '../../src/base/memory/liveness.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { isOutOfDate } from '../../src/base/memory/stale-mark.js';
import { FILE_MARKS } from '../../src/base/util/trust-tags.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry } = sessionPerTest();
beforeEach(() => {
  vi.stubEnv('HIPPO_HOME', makeRoot('import-notes-global', { init: false }));
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
});
afterEach(() => void vi.unstubAllEnvs());

const FIRST = 'the yard opens at seven';
const NEW = 'ask the crane driver first';

/** The text of a note about `word`, by its kind in the file. */
const TEXT = {
  bullet: (word: string) => `oil the ${word} on day three`,
  // No line of it is a bullet's text: a Cursor import cuts a line that a person took out from longer notes too.
  paragraph: (word: string) => `wash the ${word} on day three\nand lock the gate after that`,
  points: (word: string) => `The ${word} round:\n  - oil the ${word}\n  - check the ${word} brake`,
  long: (word: string) => `${`oil the ${word} and note the day, `.repeat(40)}then lock the gate`,
  code: (word: string) => `\`\`\`\n# oil the ${word}\nnpm run ${word}\n\`\`\``,
  short: () => 'ok',
};
const BULLETS: ReadonlySet<string> = new Set(['bullet', 'points', 'long', 'short']);

interface Block {
  /** One names a section; the other is a rule, so it is a note when nothing stands under it. */
  readonly heading: '\u00c9quipe' | 'Keep the yard gate shut';
  readonly kind: keyof typeof TEXT | 'heading alone';
  readonly word: Word;
}

/** What a person did with the row that an older release stored of the note about each word. */
const DECISIONS = { winch: 'none', hoist: 'reject', cable: 'replace', hook: 'invalidate', pulley: 'none' } as const;
type Word = keyof typeof DECISIONS;

interface Drawn {
  /** One for each word, more about any of them, and a heading at the end. */
  readonly blocks: readonly Block[];
  readonly encoding: 'utf-8' | 'utf-8 with a mark' | 'utf-16 with a mark';
  readonly end: '\n' | '\r\n' | '\r';
}

const headings = pick(['\u00c9quipe', 'Keep the yard gate shut'] as const);
const blockOf = <S extends Block['kind']>(kinds: readonly S[], words: readonly Word[]) =>
  map(both(headings, both(pick(kinds), pick(words))), ([heading, [kind, word]]): Block => ({ heading, kind, word }));
const retired = (word: Word) => blockOf(['bullet', 'points', 'long'], [word]);
/** Nobody retired it, so each file holds a long note that must stay whole. */
const LONG: Block = { heading: '\u00c9quipe', kind: 'long', word: 'pulley' };
const ANY = ['bullet', 'paragraph', 'points', 'long', 'code', 'short', 'heading alone'] as const;
const drawing = map(
  both(
    both(
      both(both(retired('winch'), retired('hoist')), both(retired('cable'), retired('hook'))),
      both(arr(blockOf(ANY, ['winch', 'hoist', 'cable', 'hook']), 1, 6), blockOf(['heading alone'], ['winch'])),
    ),
    both(pick(['utf-8', 'utf-8 with a mark', 'utf-16 with a mark'] as const), pick(['\n', '\r\n', '\r'] as const)),
  ),
  ([[[a, b], [more, alone]], [encoding, end]]): Drawn => ({
    blocks: [...a, ...b, LONG, ...more, alone],
    encoding,
    end,
  }),
);

/** What reads the file: the flag, the file's name and the form in it. */
const READERS = [
  ['--file', 'notes.txt', 'text'],
  ['--file', 'notes.json', 'json'],
  ['--cursor', '.cursorrules', 'markdown'],
  ['--file', 'notes.md', 'markdown'],
  ['--markdown', 'notes.md', 'markdown'],
  ['--claude', 'notes.md', 'markdown'],
  ['--chatgpt', 'notes.json', 'json'],
] as const;
type Reader = (typeof READERS)[number];

const textOf = ({ kind, word }: Block): string => (kind === 'heading alone' ? '' : TEXT[kind](word));
const slugOf = ({ heading }: Block): string => heading.toLowerCase().replaceAll(' ', '-');

function fileOf([, , form]: Reader, { blocks, encoding, end }: Drawn): Buffer {
  const texts = [FIRST, ...blocks.map(textOf).filter(Boolean)];
  const body = {
    text: () => texts.join('\n\n'),
    json: () => JSON.stringify(texts, null, 2),
    markdown: () =>
      [FIRST, ...blocks.map((b) => `## ${b.heading}\n\n${BULLETS.has(b.kind) ? '- ' : ''}${textOf(b)}`)].join('\n\n'),
  }[form]();
  const typed = `${encoding === 'utf-8' ? '' : '\ufeff'}${body}\n`.replaceAll('\n', end);
  return Buffer.from(typed, encoding === 'utf-16 with a mark' ? 'utf16le' : 'utf8');
}

/** What an older release stored of `block`: a point on its own, the first 1,000 characters, or no heading. */
function oldForm(block: Block, [, , form]: Reader): string {
  if (block.kind === 'points' && form === 'markdown') return `check the ${block.word} brake`;
  return textOf(block).slice(0, 1000);
}

/** The notes a person reads in the file, and what the import must do with each. */
function modelOf(reader: Reader, { blocks }: Drawn) {
  const [flag, , form] = reader;
  const headed = form === 'markdown' && flag !== '--markdown';
  const counts = { found: 1, imported: 0, skipped: 0, rejected: 0 };
  const kept = new Set([FIRST]);
  for (const block of blocks) {
    const text = textOf(block);
    const decision = DECISIONS[block.word];
    const old = blocks.find(({ word }) => word === block.word)!;
    // A code block opens on a line of its own.
    let note = headed ? `${block.heading}:${block.kind === 'code' ? '\n' : ' '}${text}` : text;
    if (text === '') {
      if (!headed || !block.heading.includes(' ')) continue;
      note = `## ${block.heading}`;
    } else if (decision !== 'none' && block.kind === old.kind) {
      // Only markdown says which lines are a point, so only there the rest of the note stays.
      const left =
        form === 'markdown' && block.kind === 'points' ? text.replace(`\n  - ${oldForm(block, reader)}`, '') : '';
      note = left && headed ? `${block.heading}: ${left}` : left;
    }
    counts.found++;
    if (note === '' && decision === 'reject') counts.rejected++;
    if (note.length >= 10) kept.add(note);
  }
  counts.imported = kept.size;
  counts.skipped = counts.found - counts.imported - counts.rejected;
  return { live: [...kept], counts };
}

const numberAfter = (stdout: string, label: string) => Number(new RegExp(`${label}.*: +(\\d+)`).exec(stdout)?.[1] ?? 0);

/** Stores what an older release made of the first note about each word, and does what a person did with it. */
async function seedOld(root: string, reader: Reader, { blocks }: Drawn, live: readonly string[]): Promise<void> {
  const [flag] = reader;
  const ctx = apiCtx(root);
  for (const [word, decision] of Object.entries(DECISIONS)) {
    const block = blocks.find((other) => other.word === word)!;
    const old = oldForm(block, reader);
    if (decision === 'none' && live.includes(old)) continue;
    const name = flag.slice(2);
    const own = { file: [], markdown: [slugOf(block)] }[name] ?? [name];
    const row = createMemory(old, { source: `import:${name}`, tags: ['imported', ...own], confidence: 'observed' });
    writeEntry(root, row);
    if (decision === 'reject') await reject(ctx, { memoryId: parseMemoryId(row.id), reason: 'wrong' });
    if (decision === 'replace') await supersede(ctx, row.id, NEW);
    if (decision === 'invalidate') {
      await memoryInvalidate(ctx, { from: '', to: null, type: 'migration' }, { onlyId: row.id });
    }
  }
}

async function checkImport(reader: Reader, drawn: Drawn): Promise<void> {
  const [flag, file] = reader;
  const { base, root } = makeStore('import-notes', { config: { embeddings: { enabled: false } } });
  const rows = () => loadAllEntries(root, 'default').filter((row) => !isSuperseded(row) && !isOutOfDate(row));
  const live = () => rows().map((row) => row.content);
  const importNotes = async (...args: string[]) => {
    const { status, stdout, stderr } = await runCliAs(['import', flag, file, ...args], { cwd: base });
    expect({ status, stderr }, 'exit code of the import').toMatchObject({ status: 0 });
    const count = (label: string) => numberAfter(stdout, label);
    return {
      found: count('found'),
      imported: count('Imported'),
      skipped: count('Skipped'),
      rejected: count('Rejected'),
    };
  };

  const model = modelOf(reader, drawn);
  await seedOld(root, reader, drawn, model.live);
  writeFileSync(join(base, file), fileOf(reader, drawn));

  expect(await importNotes('--dry-run'), 'counts of the dry run').toEqual(model.counts);
  expect(await importNotes(), 'counts of the import').toEqual(model.counts);
  if (flag === '--markdown') {
    const sections = new Set(['imported', ...FILE_MARKS, ...drawn.blocks.map(slugOf)]);
    const strays = rows().flatMap((row) => row.tags.filter((name) => !sections.has(name)));
    expect(strays, 'tags that are no section of the file').toEqual([]);
  }
  const wanted = [...model.live, NEW].sort();
  expect(live().sort(), 'current notes after the import').toEqual(wanted);
  expect((await importNotes()).imported, 'notes that a second import adds').toBe(0);
  expect(live().sort(), 'current notes after a second import').toEqual(wanted);
}

/** Only `--file` reads a file whose lines end in a bare carriage return. */
const endFor = ([flag]: Reader, drawn: Drawn): Drawn =>
  drawn.end === '\r' && flag !== '--file' ? { ...drawn, end: '\r\n' } : drawn;

it('a file of notes is stored whole, one time, and what a person retired stays out', async () => {
  for (const [n, reader] of READERS.entries()) {
    const file = map(drawing, (drawn) => endFor(reader, drawn));
    await forAll(140 + n, 1, file, (drawn) => checkImport(reader, drawn));
  }
});
