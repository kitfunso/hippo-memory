import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { filesUnder, hash8, printWhenRun, ROOT, withOrdinals } from './lib.mjs';

const ABSOLUTE = /\b(always|never)\b/i;
const FENCE = /^\s*(```|~~~)/;
const STARTS_BLOCK = /^\s*([-*+]|\d+[.)]|#|\|)(\s|$)/;
const SHOWN_CHARS = 200;

function paragraphsOf(text) {
  const paragraphs = [];
  let open;
  let fenced = false;
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (FENCE.test(raw)) {
      fenced = !fenced;
      open = undefined;
      return;
    }
    if (fenced || line === '') {
      open = undefined;
      return;
    }
    if (open && !STARTS_BLOCK.test(raw)) open.text += ` ${line}`;
    else paragraphs.push((open = { line: index + 1, text: line }));
  });
  return paragraphs;
}

function docRows(file) {
  const rows = [];
  for (const { line, text } of paragraphsOf(readFileSync(join(ROOT, file), 'utf8'))) {
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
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

export function list() {
  return withOrdinals(filesUnder('docs', (name) => name.endsWith('.md')).flatMap(docRows));
}

await printWhenRun(import.meta.url, list);
