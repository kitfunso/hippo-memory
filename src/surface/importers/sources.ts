import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type HeldBack,
  type ImportChunk,
  type ImportResult,
  type Kept,
  type TargetedImport,
  importEntriesInto,
  plainChunks,
} from './core.js';
import {
  blankBareHashes,
  collectMarkdownFiles,
  oldCursorRows,
  oldMarkdownRows,
  rowsHolding,
  splitMarkdownFrontmatter,
  withoutRows,
} from './markdown-parse.js';
import { scopedChunks, SERVER_SCOPE } from './export-scope.js';
import {
  fenceOf,
  type MarkdownItem,
  splitMarkdownItems,
} from '../../domain/agent-memories/markdown.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { readTextFile } from '../../host/json-file.js';
import { isGlobalStoreRoot } from '../../host/project-identity.js';
import {
  type JsonObject,
  type JsonValue,
  isJsonString,
  isJsonObject,
  knownOption,
} from '../../base/util/json.js';
import { identityText } from '../../base/util/same-text.js';
import { AGENT_WORDS, isAgentWorded } from '../../base/memory/agent-words.js';
import { shownText } from '../../base/memory/lead-in.js';
import { FILE_MARKS } from '../../base/util/trust-tags.js';
import { RECALL_ONLY_TAGS } from '../../base/memory/entry.js';
import { detectInstructionIn } from '../../domain/trust/instruction-detect.js';
import { INVALIDATED_TAG, SUPERSEDED_TAG } from '../../base/memory/stale-mark.js';
import {
  isQuarantineScope,
  UNTRUSTED_TAGS,
} from '../../base/scope/recall-scope.js';

const JSON_FILE = /\.json$/i;

/** Coerce one imported record (string, `{content|text: ...}` object, or anything else) into the plain-text memory chunk
 *  it represents. */
function extractMemoryText(candidate: JsonValue): string {
  if (isJsonString(candidate)) return candidate;
  const text = isJsonObject(candidate) ? (candidate['content'] ?? candidate['text']) : null;
  return isJsonString(text) ? text : '';
}

const LOWER_CONFIDENCE = ['inferred', 'stale'] as const;
const HOLDING_TAGS: readonly string[] = [...UNTRUSTED_TAGS, ...RECALL_ONLY_TAGS];
function isExportRow(row: JsonValue): row is JsonObject {
  return isJsonObject(row) && 'half_life_days' in row;
}

/** True for a row whose personal scope this store could not honour, so its note must stay out. */
function isPersonalRow(row: JsonValue): boolean {
  return isExportRow(row) && isJsonString(row.scope) && SERVER_SCOPE.test(row.scope);
}

/** True for a row that waits for a review the new store has no record of. */
function isHeldRow(row: JsonValue): boolean {
  return isExportRow(row) && isJsonString(row.scope) && isQuarantineScope(row.scope);
}

/** What holds `row` back, or undefined for a note that nothing does. What would raise trust stays
 * behind, since a file cannot vouch for itself. */
function heldBack(row: JsonObject): HeldBack | undefined {
  const tags = Array.isArray(row.tags) ? row.tags : [];
  const lower = knownOption(LOWER_CONFIDENCE, row.confidence);
  const held: HeldBack = {
    scope: isJsonString(row.scope) && row.scope !== '' ? row.scope : null,
    confidence: lower ?? 'observed',
    tags: HOLDING_TAGS.filter((tag) => tags.includes(tag)),
    staleMarks:
      lower === 'stale' ? [INVALIDATED_TAG, SUPERSEDED_TAG].filter((m) => tags.includes(m)) : [],
  };
  const free = held.scope === null && lower === undefined && held.tags.length === 0;
  return free ? undefined : held;
}

type Answer = Parameters<typeof identityText>[0];

/** True for a pinned row of an export that this import may pin too. */
function keepsPin(row: JsonObject, note: Answer, options: TargetedImport): boolean {
  const tags = [...(Array.isArray(row.tags) ? row.tags : []), ...(options.extraTags ?? [])];
  return (
    row.pinned === true &&
    !options.noPins &&
    !UNTRUSTED_TAGS.some((tag) => tags.includes(tag)) &&
    knownOption(LOWER_CONFIDENCE, row.confidence) === undefined &&
    // The global store pins for all projects, so only a note of no project keeps its pin there.
    (row.origin_project === '' || !isGlobalStoreRoot(options.target.root)) &&
    !detectInstructionIn(note).flagged
  );
}

/** A date of an export row as UTC text; undefined when it is no date or lies after `now`. */
function pastDate(value: JsonValue | undefined, now: Date): string | undefined {
  const time = isJsonString(value) ? Date.parse(value) : Number.NaN;
  return time <= now.getTime() ? new Date(time).toISOString() : undefined;
}

/** The pin and dates a row of an export brings, and whether the agent said it by itself. */
function keptOf(row: JsonObject, note: Answer, options: TargetedImport): Kept {
  const now = options.target.clock();
  const created = pastDate(row.created, now);
  const validFrom = pastDate(row.valid_from, now);
  const source = isJsonString(row.source) ? row.source : '';
  const artifactRef = isJsonString(row.artifact_ref) ? row.artifact_ref : null;
  return {
    pinned: keepsPin(row, note, options),
    ...(created && { created }),
    ...(validFrom && { validFrom }),
    ...(isAgentWorded({ source, artifactRef }) && { artifactRef: AGENT_WORDS }),
  };
}

/** What the reader of a hippo export is told: what its notes lose, and how many stayed out. */
function exportWarning(
  filePath: string,
  { replaced, personal, inReview }: Record<'replaced' | 'personal' | 'inReview', number>,
): string {
  const lines = [
    `${filePath} is a hippo export; its notes come in as new memories, without most tags, ` +
      'their source or the mark that a note was checked.',
    'A private, replaced or uncertain note keeps that mark. A note that is in this store already stays as it is.',
  ];
  if (replaced > 0) lines.push(`Left out, replaced by a newer note: ${replaced}.`);
  if (personal > 0) lines.push(`Left out, personal to one person on a server: ${personal}.`);
  if (inReview > 0) lines.push(`Left out, still waiting for review: ${inReview}.`);
  lines.push("To keep everything, copy the project's .hippo folder instead.");
  return lines.join(' ');
}

/** One listed record as a note. A row of a hippo export keeps the question its text answers in
 * front, its pin and dates, and what held it back. */
function noteOf(row: JsonValue, options: TargetedImport): ImportChunk {
  const content = extractMemoryText(row);
  if (content === '' || !isExportRow(row)) return { text: content };
  const leadIn = isJsonString(row.lead_in) ? row.lead_in : '';
  const answer = { content, leadIn };
  const text = leadIn === '' ? content : shownText(answer);
  const note = { text, held: heldBack(row), kept: keptOf(row, answer, options) };
  if (leadIn === '') return note;
  const sameAs = identityText(answer);
  return { ...note, was: [content], alsoStoredAs: [content, sameAs], sameAs };
}

/** Lower goes first, and the first of equal texts comes in: free before held back, then the person's
 * before the agent's, then the pinned one. */
function turnOf({ held, kept }: ImportChunk): number {
  return (held ? 4 : 0) + (kept?.artifactRef ? 2 : 0) + (kept?.pinned ? 0 : 1);
}

/** The memories a JSON file lists, or undefined when it is not JSON. Throws on JSON of another
 * shape, whose raw lines are no memories. */
function jsonMemories(
  filePath: string,
  raw: string,
  readAs: string,
  options: TargetedImport,
): ImportChunk[] | undefined {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn(
      `import: ${filePath} is not valid JSON (${errorMessage(err)}); reading it as ${readAs}`,
      errorFields(err),
    );
    return undefined;
  }
  const listed = isJsonObject(parsed) ? parsed.memories : parsed;
  if (!Array.isArray(listed)) throw new Error(`${filePath} is JSON without a list of memories`);
  const current = listed.filter((row) => !(isJsonObject(row) && row.superseded_by));
  const open = current.filter((row) => !isPersonalRow(row));
  const list = open.filter((row) => !isHeldRow(row));
  if (listed.some(isExportRow)) {
    const leftOut = {
      replaced: listed.length - current.length,
      personal: current.length - open.length,
      inReview: open.length - list.length,
    };
    log.warn(`import: ${exportWarning(filePath, leftOut)}`);
  }
  const notes = list.map((row) => noteOf(row, options)).filter(({ text }) => text !== '');
  if (list.length > 0 && notes.length === 0) {
    throw new Error(
      `${filePath} holds no memories in a known shape (a list of strings or of {"content": ...})`,
    );
  }
  return notes.sort((a, b) => turnOf(a) - turnOf(b));
}

/** One note per line of plain text. */
function noteLines(raw: string): ImportChunk[] {
  const lines = raw.split('\n').map((l) => l.trim());
  return plainChunks(lines.filter(Boolean));
}

/** Parse a ChatGPT memory export: a JSON array of strings or `{content, created}` objects,
 * `{"memories": [...]}`, or plain text with one memory per line. */
function parseChatGPTFile(filePath: string, options: TargetedImport): ImportChunk[] {
  const raw = readTextFile(filePath).trim();

  if (raw.startsWith('[') || raw.startsWith('{')) {
    const notes = jsonMemories(filePath, raw, 'plain text', options);
    if (notes !== undefined) return notes;
  }

  return scopedChunks(raw, noteLines);
}

export function importChatGPTInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseChatGPTFile(filePath, options);
  return importEntriesInto(chunks, 'import:chatgpt', ['imported', 'chatgpt'], options);
}

const HIPPO_START = '<!-- hippo:start -->';
const HIPPO_END = '<!-- hippo:end -->';

/** Strip the hippo hook block from markdown content. */
function stripHippoBlock(content: string): string {
  const startIdx = content.indexOf(HIPPO_START);
  const endIdx = content.indexOf(HIPPO_END);
  if (startIdx === -1 || endIdx === -1) return content;
  return content.slice(0, startIdx) + content.slice(endIdx + HIPPO_END.length);
}

/** One item as a note, led by its heading. */
export function itemChunk(
  item: Pick<MarkdownItem, 'heading' | 'headingLine' | 'text'>,
  was = oldMarkdownRows(item.text, item.headingLine),
): ImportChunk {
  const { heading, headingLine, text } = item;
  // A fence opens its block only at the start of a line.
  const gap = fenceOf(text.split('\n', 1)[0]) === null ? ' ' : '\n';
  const whole = heading === '' ? text : `${heading}:${gap}${text}`;
  return {
    text: whole,
    was,
    alsoStoredAs: heading === '' ? [] : [text, `${headingLine} ${text}`],
    without: (rows) => {
      const rest = withoutRows(item, rows);
      return rest === null ? null : itemChunk({ ...item, text: rest }, [...was, whole]);
    },
  };
}

/** One chunk per bullet, paragraph or code block, led by its heading, and one per heading that is
 * itself the rule, with its marks, as releases to 3.37.0 stored it. `oldRows` are the rows an older
 * release made of the file, when it did not split it as markdown. */
function splitMarkdown(content: string, oldRows?: readonly string[][]): ImportChunk[] {
  return splitMarkdownItems(content, true).map((item) =>
    itemChunk(item, oldRows && rowsHolding(oldRows, item.text)),
  );
}

/** Parse CLAUDE.md or Claude memory.json. */
function parseClaudeFile(filePath: string, options: TargetedImport): ImportChunk[] {
  const raw = readTextFile(filePath);

  if (JSON_FILE.test(filePath)) {
    const notes = jsonMemories(filePath, raw.trim(), 'markdown', options);
    if (notes !== undefined) return notes;
  }

  return scopedChunks(stripHippoBlock(raw), splitMarkdown);
}

export function importClaudeInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseClaudeFile(filePath, options);
  return importEntriesInto(chunks, 'import:claude', ['imported', 'claude'], options);
}

const CURSOR_RULE_FILE = /\.mdc?$/i;

/** Import `.cursorrules`, one rule file, or a `.cursor/rules` tree of `.mdc` and `.md` rules. */
export function importCursorInto(sourcePath: string, options: TargetedImport): ImportResult {
  const files = fs.statSync(sourcePath).isDirectory()
    ? collectMarkdownFiles(sourcePath, options.hippoRoot, CURSOR_RULE_FILE).map((rel) =>
        path.join(sourcePath, rel),
      )
    : [sourcePath];
  const chunks = files.flatMap((file): ImportChunk[] => {
    const raw = readTextFile(file);
    // A .cursorrules file has no frontmatter, so its text between two rules (---) stays.
    const body = CURSOR_RULE_FILE.test(file) ? splitMarkdownFrontmatter(raw).body : raw;
    return scopedChunks(body, (text) => splitMarkdown(blankBareHashes(text), oldCursorRows(text)));
  });
  return importEntriesInto(chunks, 'import:cursor', ['imported', 'cursor'], options);
}

/**
 * Split a generic file into chunks: markdown on bullets and paragraphs, plain text on double newlines
 * or one per line.
 */
function parseGenericFile(filePath: string, options: TargetedImport): ImportChunk[] {
  // CRLF would hide the blank lines between paragraphs.
  const raw = readTextFile(filePath).replace(/\r\n?/g, '\n');
  if (JSON_FILE.test(filePath)) {
    const notes = jsonMemories(filePath, raw.trim(), 'plain text', options);
    if (notes !== undefined) return notes;
  }
  const isMarkdown = filePath.endsWith('.md') || filePath.endsWith('.mdx');

  return scopedChunks(raw, isMarkdown ? splitMarkdown : textChunks);
}

/** A plain text file: one note per paragraph, or per line when it is one paragraph. */
function textChunks(raw: string): ImportChunk[] {
  const byParagraph = raw
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (byParagraph.length > 1) return plainChunks(byParagraph);

  return noteLines(raw);
}

export function importGenericFileInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseGenericFile(filePath, options);
  return importEntriesInto(chunks, 'import:file', ['imported'], options, FILE_MARKS);
}
