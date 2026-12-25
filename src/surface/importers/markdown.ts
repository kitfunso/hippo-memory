import { readTextFile } from '../../host/json-file.js';
import { splitMarkdownItems } from '../../domain/agent-memories/markdown.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import {
  type ImportChunk,
  type ImportResult,
  type TargetedImport,
  importEntriesInto,
} from './core.js';
import { oldMarkdownRows } from './markdown-parse.js';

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

  // importEntries takes one tag set per call, so each section's chunks go in as one call.
  const bySlug = new Map<string, ImportChunk[]>();
  for (const { heading, text } of splitMarkdownItems(raw)) {
    const slug = slugify(heading);
    const list = bySlug.get(slug) ?? [];
    list.push({ text, was: oldMarkdownRows(text) });
    bySlug.set(slug, list);
  }

  const written = new Set<string>();
  let totalResult: ImportResult = { total: 0, imported: 0, skipped: 0, rejected: 0, entries: [] };

  for (const [slug, chunks] of bySlug.entries()) {
    const sectionTags = slug ? ['imported', slug] : ['imported'];
    const result = importEntriesInto(chunks, 'import:markdown', sectionTags, {
      ...options,
      written,
    });
    totalResult = {
      total: totalResult.total + result.total,
      imported: totalResult.imported + result.imported,
      skipped: totalResult.skipped + result.skipped,
      // rejected and redacted are optional on ImportResult, so either side may be undefined.
      rejected: (totalResult.rejected ?? 0) + (result.rejected ?? 0),
      redacted: (totalResult.redacted ?? 0) + (result.redacted ?? 0),
      entries: [...totalResult.entries, ...result.entries],
    };
  }

  return totalResult;
}
