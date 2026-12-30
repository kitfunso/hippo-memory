import { readTextFile } from '../../host/json-file.js';
import { splitMarkdownItems } from '../../domain/agent-memories/markdown.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { FILE_MARKS } from '../../base/util/trust-tags.js';
import {
  type ImportChunk,
  type ImportResult,
  type TargetedImport,
  importEntriesInto,
} from './core.js';
import { itemChunk } from './sources.js';

const SLUG_MAX_CHARS = 50;

/** Slugify a heading for use as a tag.
 *  "Data Pipeline & Cache" -> "data-pipeline-cache" */
function slugify(heading: string): string {
  const slug = heading
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
  return truncateCodePointSafe(slug, SLUG_MAX_CHARS);
}

export function importMarkdownInto(filePath: string, options: TargetedImport): ImportResult {
  const raw = readTextFile(filePath);

  // The notes of one section go in together.
  const bySlug = new Map<string, ImportChunk[]>();
  for (const { heading, text } of splitMarkdownItems(raw)) {
    const slug = slugify(heading);
    const list = bySlug.get(slug) ?? [];
    list.push({ ...itemChunk({ heading: '', headingLine: '', text }), tag: slug });
    bySlug.set(slug, list);
  }

  const chunks = [...bySlug.values()].flat();
  return importEntriesInto(chunks, 'import:markdown', ['imported'], options, FILE_MARKS);
}
