import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type HeldBack,
  type ImportChunk,
  type ImportResult,
  type TargetedImport,
  importEntriesInto,
  plainChunks,
} from './core.js';
import {
  collectMarkdownFiles,
  oldMarkdownRows,
  splitMarkdownFrontmatter,
} from './markdown-parse.js';
import { splitMarkdownItems } from '../../domain/agent-memories/markdown.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { readTextFile } from '../../host/json-file.js';
import {
  type JsonObject,
  type JsonValue,
  isJsonString,
  isJsonObject,
  knownOption,
} from '../../base/util/json.js';
import { identityText } from '../../base/util/same-text.js';
import { shownText } from '../../base/memory/lead-in.js';
import { RECALL_ONLY_TAGS } from '../../base/memory/entry.js';
import { INVALIDATED_TAG, SUPERSEDED_TAG } from '../../base/memory/stale-mark.js';
import {
  isQuarantineScope,
  QUARANTINE_SCOPE_PREFIX,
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
/** Scopes that only the server may set, held for review or not. */
const SERVER_SCOPE = new RegExp(`^(?:${QUARANTINE_SCOPE_PREFIX})?personal:`, 'i');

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

/** What the reader of a hippo export is told: what its notes lose, and how many stayed out. */
function exportWarning(
  filePath: string,
  { replaced, personal, inReview }: Record<'replaced' | 'personal' | 'inReview', number>,
): string {
  const lines = [
    `${filePath} is a hippo export; its notes come in as new memories, without pins, dates and most tags.`,
    'A private, replaced or uncertain note keeps that mark. A note that is in this store already stays as it is.',
  ];
  if (replaced > 0) lines.push(`Left out, replaced by a newer note: ${replaced}.`);
  if (personal > 0) lines.push(`Left out, personal to one person on a server: ${personal}.`);
  if (inReview > 0) lines.push(`Left out, still waiting for review: ${inReview}.`);
  lines.push("To keep everything, copy the project's .hippo folder instead.");
  return lines.join(' ');
}

/** One listed record as a note. A row of a hippo export keeps the question its text answers in
 * front, and what held it back. */
function noteOf(row: JsonValue): ImportChunk {
  const content = extractMemoryText(row);
  if (content === '' || !isExportRow(row)) return { text: content };
  const held = heldBack(row);
  if (!isJsonString(row.lead_in) || row.lead_in === '') return { text: content, held };
  const answer = { content, leadIn: row.lead_in };
  return {
    text: shownText(answer),
    was: [content],
    alsoStoredAs: [content, identityText(answer)],
    held,
  };
}

/** The memories a JSON file lists, or undefined when it is not JSON. Throws on JSON of another
 * shape, whose raw lines are no memories. */
function jsonMemories(filePath: string, raw: string, readAs: string): ImportChunk[] | undefined {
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
  const notes = list.map(noteOf).filter(({ text }) => text !== '');
  if (list.length > 0 && notes.length === 0) {
    throw new Error(
      `${filePath} holds no memories in a known shape (a list of strings or of {"content": ...})`,
    );
  }
  // One of two equal texts comes in, so the copy that nothing holds back goes first.
  return [...notes.filter(({ held }) => !held), ...notes.filter(({ held }) => held)];
}

/** One note per line of plain text. */
function noteLines(raw: string): ImportChunk[] {
  const lines = raw.split('\n').map((l) => l.trim());
  return plainChunks(lines.filter(Boolean));
}

/** Parse a ChatGPT memory export: a JSON array of strings or `{content, created}` objects,
 * `{"memories": [...]}`, or plain text with one memory per line. */
function parseChatGPTFile(filePath: string): ImportChunk[] {
  const raw = readTextFile(filePath).trim();

  if (raw.startsWith('[') || raw.startsWith('{')) {
    const notes = jsonMemories(filePath, raw, 'plain text');
    if (notes !== undefined) return notes;
  }

  return noteLines(raw);
}

export function importChatGPTInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseChatGPTFile(filePath);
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

/** One chunk per bullet, paragraph or code block, led by its heading, and one per heading that is
 * itself the rule, with its marks, as releases to 3.37.0 stored it. */
function splitMarkdown(content: string): ImportChunk[] {
  return splitMarkdownItems(content, true).map(({ heading, headingLine, text }) => ({
    text: heading === '' ? text : `${heading}: ${text}`,
    was: oldMarkdownRows(text, headingLine),
    alsoStoredAs: heading === '' ? [] : [text, `${headingLine} ${text}`],
  }));
}

/** Parse CLAUDE.md or Claude memory.json. */
function parseClaudeFile(filePath: string): ImportChunk[] {
  const raw = readTextFile(filePath);

  if (JSON_FILE.test(filePath)) {
    const notes = jsonMemories(filePath, raw.trim(), 'markdown');
    if (notes !== undefined) return notes;
  }

  const cleaned = stripHippoBlock(raw);
  return splitMarkdown(cleaned);
}

export function importClaudeInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseClaudeFile(filePath);
  return importEntriesInto(chunks, 'import:claude', ['imported', 'claude'], options);
}

/** Split cursor rules file into chunks.
 *  Priority: numbered items, then bullet points, then double newlines. */
function parseCursorFile(content: string): string[] {
  const chunks: string[] = [];
  const lines = content.split('\n');
  let current = '';

  for (const line of lines) {
    const trimmed = line.trim();

    // A bare '#' is an empty comment line, so it ends the rule like a blank line.
    if (!trimmed || trimmed === '#') {
      if (current.trim()) {
        chunks.push(current.trim());
        current = '';
      }
      continue;
    }

    const ruleStart = cursorRuleStart(trimmed);
    if (ruleStart !== null) {
      if (current.trim()) {
        chunks.push(current.trim());
        current = '';
      }
      current = ruleStart;
      continue;
    }

    current = current ? current + ' ' + trimmed : trimmed;
  }

  if (current.trim()) chunks.push(current.trim());

  // Also split on double newlines within chunks if they somehow ended up there
  return chunks.flatMap((c) => {
    const parts = c.split(/\n{2,}/);
    return parts.map((p) => p.trim()).filter(Boolean);
  });
}

/** The rule text a numbered item or bullet opens, or null when the line opens no rule. */
function cursorRuleStart(trimmed: string): string | null {
  if (/^\d+\.\s+/.test(trimmed)) return trimmed.replace(/^\d+\.\s+/, '').trim();
  if (/^[-*]\s+/.test(trimmed)) return trimmed.replace(/^[-*]\s+/, '').trim();
  return null;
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
    return CURSOR_RULE_FILE.test(file)
      ? splitMarkdown(splitMarkdownFrontmatter(raw).body)
      : plainChunks(parseCursorFile(raw));
  });
  return importEntriesInto(chunks, 'import:cursor', ['imported', 'cursor'], options);
}

/**
 * Split a generic file into chunks: markdown on bullets and paragraphs, plain text on double newlines
 * or one per line.
 */
function parseGenericFile(filePath: string): ImportChunk[] {
  // CRLF would hide the blank lines between paragraphs.
  const raw = readTextFile(filePath).replace(/\r\n?/g, '\n');
  if (JSON_FILE.test(filePath)) {
    const notes = jsonMemories(filePath, raw.trim(), 'plain text');
    if (notes !== undefined) return notes;
  }
  const isMarkdown = filePath.endsWith('.md') || filePath.endsWith('.mdx');

  if (isMarkdown) {
    return splitMarkdown(raw);
  }

  const byParagraph = raw
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (byParagraph.length > 1) return plainChunks(byParagraph);

  return noteLines(raw);
}

export function importGenericFileInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseGenericFile(filePath);
  return importEntriesInto(chunks, 'import:file', ['imported'], options);
}
