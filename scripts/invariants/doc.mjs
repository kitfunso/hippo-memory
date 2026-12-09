import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { filesUnder, hash8, printWhenRun, ROOT, withOrdinals } from './lib.mjs';

const ABSOLUTE = /\b(always|never)\b/i;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const STARTS_BLOCK = /^\s*([-*+]|\d+[.)]|#|\|)(\s|$)/;
const SHOWN_CHARS = 200;
const isMarkdown = (name) => name.endsWith('.md');

function fenceOf(raw) {
  const match = FENCE.exec(raw);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return undefined;
  return { char: match[1][0], length: match[1].length, rest: match[2].trim() };
}

const closes = (open, line) =>
  line !== undefined && line.char === open.char && line.length >= open.length && line.rest === '';

function paragraphsOf(text) {
  const paragraphs = [];
  let open;
  let fence;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    const marker = fenceOf(raw);
    if (fence ? closes(fence, marker) : marker) {
      fence = fence ? undefined : marker;
      open = undefined;
      return;
    }
    if (fence || line === '') {
      open = undefined;
      return;
    }
    if (open && !STARTS_BLOCK.test(raw)) open.text += ` ${line}`;
    else paragraphs.push((open = { line: index + 1, text: line }));
  });
  return paragraphs;
}

export function docRowsIn(file, text) {
  const rows = [];
  for (const { line, text: paragraph } of paragraphsOf(text)) {
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
      if (!ABSOLUTE.test(sentence)) continue;
      const flat = sentence.split(/\s+/).join(' ');
      rows.push({
        key: `doc:${file}:${hash8(flat)}`,
        source: 'doc',
        where: `${file}:${line}`,
        text: flat.slice(0, SHOWN_CHARS),
      });
    }
  }
  return rows;
}

export function docFiles() {
  const root = readdirSync(ROOT, { withFileTypes: true }).filter((entry) => entry.isFile() && isMarkdown(entry.name));
  return [...root.map((entry) => entry.name).sort(), ...filesUnder('docs', isMarkdown)];
}

export function list() {
  return withOrdinals(docFiles().flatMap((file) => docRowsIn(file, readFileSync(join(ROOT, file), 'utf8'))));
}

await printWhenRun(import.meta.url, list);
