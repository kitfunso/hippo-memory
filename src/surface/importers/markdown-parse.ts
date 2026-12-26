import * as fs from 'node:fs';
import * as path from 'node:path';
import { realpathOrResolve } from '../../host/real-path.js';
import {
  closesFence,
  fenceOf,
  readsAsRule,
  type MarkdownItem,
} from '../../domain/agent-memories/markdown.js';
import { duplicateKey } from '../../base/util/same-text.js';

/**
 * Minimal inline frontmatter split (no YAML dep) on a leading `---\n...\n---\n` block; returns
 * the key-value map plus the body, or an empty `fm` and the original content when no well-formed
 * block is present. */
interface FrontmatterParseResult {
  fm: Record<string, string>;
  body: string;
}

export function splitMarkdownFrontmatter(raw: string): FrontmatterParseResult {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: {}, body: raw };
  const block = m[1];
  const body = raw.slice(m[0].length);
  const fm: Record<string, string> = {};
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if (val === '') {
      // YAML block-style list (`key:` then indented `- item` lines, common in Obsidian/Dendron):
      // collect into a comma-joined value for frontmatterList.
      const items: string[] = [];
      let j = i + 1;
      let item: RegExpMatchArray | null;
      while (j < lines.length && (item = lines[j].match(/^\s+-\s+(.+?)\s*$/)) !== null) {
        items.push(item[1].replace(/^['"]|['"]$/g, '').trim());
        j++;
      }
      if (items.length) {
        val = items.join(', ');
        i = j - 1;
      }
    }
    fm[kv[1]] = val;
  }
  return { fm, body };
}

// Where 3.37.0 and older began a new row; the splitter now keeps the whole text as one memory.
const OLD_ROW_START = /\n\s*(?:\n|(?:[-*+]|\d+\.)\s+|(?=#{1,6}\s))/;

/** The rows release 3.37.0 and older made of one markdown item: one per list line, paragraph and
 * comment line, and a paragraph right under a heading went in behind `headingLine`. */
export function oldMarkdownRows(text: string, headingLine = ''): string[] {
  const rows = text.split(OLD_ROW_START).map((row) => row.trim().replace(/\s*\n\s*/g, ' '));
  return headingLine === '' ? rows : [`${headingLine} ${rows[0]}`, ...rows];
}

// Cursor rules files had a splitter of their own.
const OLD_CURSOR_MARK = /^(?:[-*]|\d+\.)\s+/;

/** The lines of each row an older release made of a Cursor rules file: any line without a list mark,
 * a heading too, went on the end of the row above it. */
export function oldCursorRows(body: string): string[][] {
  const rows: string[][] = [];
  let open = false;
  for (const line of body.split('\n').map((l) => l.trim())) {
    if (line === '' || line === '#') {
      open = false;
    } else if (open && !OLD_CURSOR_MARK.test(line)) {
      rows[rows.length - 1].push(line);
    } else {
      rows.push([line.replace(OLD_CURSOR_MARK, '').trim()]);
      open = true;
    }
  }
  return rows;
}

const LIST_MARK = /^(?:[-*+]|\d+[.)])\s+/;
const withoutMark = (line: string): string => line.trim().replace(LIST_MARK, '');

/** The `rows` one of whose lines is a whole line of `text`. */
export function rowsHolding(rows: readonly (readonly string[])[], text: string): string[] {
  // A lone brace stands in many rows.
  const words = new Set(
    text
      .split('\n')
      .map(withoutMark)
      .filter((l) => /\p{L}/u.test(l)),
  );
  return rows
    .filter((row) => row.some((l) => words.has(withoutMark(l))))
    .map((row) => row.join(' '));
}

/** Where the lines that an older release stored as `row` stand in `lines`. */
function rowAt(lines: readonly string[], row: string): { start: number; count: number } | null {
  const wanted = duplicateKey(withoutMark(row));
  for (let start = 0; start < lines.length; start++) {
    let joined = '';
    for (let i = start; i < lines.length && lines[i].trim() !== ''; i++) {
      joined = `${joined} ${lines[i]}`;
      if (duplicateKey(withoutMark(joined)) === wanted) return { start, count: i - start + 1 };
    }
  }
  return null;
}

/** True when `lines`, left of an item that began with `first`, only name what stood under them. */
function onlyNames(lines: readonly string[], first: string): boolean {
  const said = lines.filter((l) => /[\p{L}\p{N}]/u.test(l));
  if (said.every((l) => /[:\uff1a]\s*$/.test(l))) return true;
  return said.length === 1 && said[0] === first && !readsAsRule(first);
}

/** The item's text without the old `rows`, or null when a row is not whole in it, takes the edge of
 * a code block, or leaves nothing that says something. */
export function withoutRows(
  { headingLine, text }: Pick<MarkdownItem, 'headingLine' | 'text'>,
  rows: Iterable<string>,
): string | null {
  const lines = text.split('\n');
  const [first] = lines;
  const behind = `${headingLine} `;
  const bare = [...rows].map((row) => (row.startsWith(behind) ? row.slice(behind.length) : row));
  for (const row of new Set(bare)) {
    let at = rowAt(lines, row);
    if (at === null) return null;
    for (; at !== null; at = rowAt(lines, row)) {
      const cut = lines.splice(at.start, at.count);
      if (cut.some((line) => fenceOf(line) !== null)) return null;
    }
  }
  return onlyNames(lines, first) ? null : lines.join('\n').trim();
}

/** `body` with each line that is only `#` left blank, so it ends a rule; a code block keeps its own. */
export function blankBareHashes(body: string): string {
  let fence: string | null = null;
  const lines = body.split('\n').map((line) => {
    if (fence === null) {
      fence = fenceOf(line);
      return line.trim() === '#' ? '' : line;
    }
    if (closesFence(line, fence)) fence = null;
    return line;
  });
  return lines.join('\n');
}

/**
 * Pull a frontmatter field that may be a YAML flow list (`[a, b]`), a comma-separated scalar, or
 * one token into a string[]; quotes and brackets are stripped and empty entries dropped. */
export function frontmatterList(value: string | undefined): string[] {
  if (!value) return [];
  let v = value.trim();
  if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1);
  return v
    .split(',')
    .map((s) =>
      s
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .trim(),
    )
    .filter(Boolean);
}

/**
 * Parse `[[wikilinks]]` from body text: `[[target]]` and `[[target|alias]]` both yield `target`;
 * de-duplicated, order-preserving. Embeds (`![[...]]`) match too, because the leading `!` is
 * outside the capture and a candidate target is harmless. */
export function parseWikilinks(body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /\[\[([^\]]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const inner = match[1];
    const target = (inner.split('|')[0] ?? '').trim();
    if (!target) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

/**
 * Recursively collect files matching `match` (`*.md` default) under `root` as forward-slash
 * relative paths; symlinks are not followed. Skips dot-directories and the Hippo store path so a
 * vault containing the store never imports its own mirror files; importVault handles
 * root-IS-the-store.
 */
export function collectMarkdownFiles(
  root: string,
  hippoRoot: string,
  match: RegExp = /\.md$/i,
): string[] {
  const out: string[] = [];
  // Canonicalize (realpath) so a non-dot HIPPO_HOME store nested in the vault is skipped even via a
  // junction or Windows case alias.
  const resolvedHippoRoot = realpathOrResolve(hippoRoot);
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        // Skip dot-dirs (config/system, incl. the default `.hippo` store) and the canonicalized
        // store path (covers a HIPPO_HOME outside `.hippo`).
        if (ent.name.startsWith('.')) continue;
        if (realpathOrResolve(abs) === resolvedHippoRoot) continue;
        walk(abs);
      } else if (ent.isFile() && match.test(ent.name)) {
        out.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  out.sort();
  return out;
}
