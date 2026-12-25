import * as fs from 'node:fs';
import * as path from 'node:path';
import {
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
import { type JsonValue, isJsonString, isJsonObject } from '../../base/util/json.js';

const JSON_FILE = /\.json$/i;

/** Coerce one imported record (string, `{content|text: ...}` object, or anything else) into the plain-text memory chunk
 *  it represents. */
function extractMemoryText(candidate: JsonValue): string {
  if (isJsonString(candidate)) return candidate;
  const text = isJsonObject(candidate) ? (candidate['content'] ?? candidate['text']) : null;
  return isJsonString(text) ? text : '';
}

/** The memories a JSON file lists, or undefined when it is not JSON. Throws on JSON of another
 * shape, whose raw lines are no memories. */
function jsonMemories(filePath: string, raw: string, readAs: string): string[] | undefined {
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
  const list = listed.filter((row) => !(isJsonObject(row) && row.superseded_by));
  if (list.some((row) => isJsonObject(row) && 'half_life_days' in row)) {
    log.warn(
      `import: ${filePath} is a hippo export; only its note text comes in, without tags, pins, scopes or dates`,
    );
  }
  const texts = list.map(extractMemoryText).filter(Boolean);
  if (list.length > 0 && texts.length === 0) {
    throw new Error(
      `${filePath} holds no memories in a known shape (a list of strings or of {"content": ...})`,
    );
  }
  return texts;
}

/** Parse a ChatGPT memory export: a JSON array of strings or `{content, created}` objects,
 * `{"memories": [...]}`, or plain text with one memory per line. */
function parseChatGPTFile(filePath: string): string[] {
  const raw = readTextFile(filePath).trim();

  if (raw.startsWith('[') || raw.startsWith('{')) {
    const texts = jsonMemories(filePath, raw, 'plain text');
    if (texts !== undefined) return texts;
  }

  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function importChatGPTInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = plainChunks(parseChatGPTFile(filePath));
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
    const texts = jsonMemories(filePath, raw.trim(), 'markdown');
    if (texts !== undefined) return plainChunks(texts);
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
    const texts = jsonMemories(filePath, raw.trim(), 'plain text');
    if (texts !== undefined) return plainChunks(texts);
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

  const byLine = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return plainChunks(byLine);
}

export function importGenericFileInto(filePath: string, options: TargetedImport): ImportResult {
  const chunks = parseGenericFile(filePath);
  return importEntriesInto(chunks, 'import:file', ['imported'], options);
}
