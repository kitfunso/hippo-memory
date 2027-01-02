// Reads JSON that holds comments and trailing commas, and edits one server entry without rewriting the text.

import {
  parseJson,
  tryParseJson,
  type JsonObject,
  type JsonValue,
} from '../../../base/util/json.js';
import { jsonTextStyle } from './mcp-config.js';

const COMMENT_OR_STRING = /("(?:\\.|[^"\\\r\n])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA_OR_STRING = /("(?:\\.|[^"\\\r\n])*")|,(?=\s*[}\]])/g;
const TOKEN = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

/** Comments and a BOM become spaces, so an offset into the result is an offset into `text`. */
function blank(text: string): string {
  return text
    .replace(/^\uFEFF/, ' ')
    .replace(
      COMMENT_OR_STRING,
      (match, quoted?: string) => quoted ?? match.replace(/[^\r\n]/g, ' '),
    );
}

export function parseJsonc(text: string): JsonValue | undefined {
  return tryParseJson(
    blank(text).replace(TRAILING_COMMA_OR_STRING, (_, quoted?: string) => quoted ?? ' '),
  );
}

interface Member {
  readonly name: string;
  readonly start: number;
  readonly colon: number;
  readonly end: number;
}

/** The members of the object that opens at `open`, in text that already parses. */
function members(bare: string, open: number): Member[] {
  const found: Member[] = [];
  let current: { name: string; start: number; colon: number } | null = null;
  let depth = 0;
  let end = open;
  for (const match of bare.slice(open).matchAll(TOKEN)) {
    const token = match[0];
    const at = open + match.index;
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    if (depth === 0 || (depth === 1 && token === ',')) {
      if (current !== null) found.push({ ...current, end });
      current = null;
      if (depth === 0) break;
    } else if (depth === 1 && current === null && token.startsWith('"')) {
      current = { name: String(parseJson(token)), start: at, colon: at };
    } else if (depth === 1 && token === ':' && current !== null) {
      current.colon = at;
    }
    end = at + token.length;
  }
  return found;
}

/** Where the object under the root's `key` opens; the last one wins, as in JSON.parse. */
function tableOpen(bare: string, key: string): number | undefined {
  const table = members(bare, bare.indexOf('{'))
    .filter((member) => member.name === key)
    .at(-1);
  return table === undefined ? undefined : bare.indexOf('{', table.colon);
}

export function insertServer(text: string, key: string, name: string, server: JsonObject): string {
  const bare = blank(text);
  const table = tableOpen(bare, key);
  const open = table ?? bare.indexOf('{');
  // Trimmed, so a blanked BOM or leading comment is not taken for the indent.
  const { eol, indent } = jsonTextStyle(bare.trimStart());
  const depth = table === undefined ? 1 : 2;
  const [label, value] = table === undefined ? [key, { [name]: server }] : [name, server];
  // Against the brace of an empty table: the sign `removeServer` reads to leave the user's table in place.
  const theirs = table !== undefined && /^\{\s*\}/.test(text.slice(open));
  const line = eol + indent.repeat(theirs ? 1 : depth);
  const body = JSON.stringify(value, null, indent).replace(/\n/g, line);
  const comma = members(bare, open).length > 0 ? ',' : '';
  const added = `${theirs ? '' : line}${JSON.stringify(label)}: ${body}${comma}`;
  return text.slice(0, open + 1) + added + text.slice(open + 1);
}

/** Cuts the line start before a member, the member and one comma; nothing else moves. */
function cutMember(text: string, open: number, name: string): string {
  const bare = blank(text);
  const all = members(bare, open);
  const index = all.map((member) => member.name).lastIndexOf(name);
  if (index < 0) return text;
  const { start, end } = all[index];
  const lineStart = /\r?\n[ \t]*$/.exec(text.slice(0, start))?.index ?? start;
  const cuts: [number, number][] = [[lineStart, end]];
  const after = bare.slice(end).search(/\S/) + end;
  if (bare[after] === ',') cuts.push([after, after + 1]);
  else if (index > 0) {
    const before = bare.indexOf(',', all[index - 1].end);
    cuts.unshift([before, before + 1]);
  }
  return cuts.reduceRight((out, [from, to]) => out.slice(0, from) + out.slice(to), text);
}

/** The reverse of `insertServer`; a table it added that then holds only blanks goes too. */
export function removeServer(text: string, key: string, name: string): string {
  const open = tableOpen(blank(text), key);
  if (open === undefined) return text;
  const entry = members(blank(text), open)
    .filter((member) => member.name === name)
    .at(-1);
  // One line against the brace is a hand-written or minified table, which goes as before.
  const theirs = entry?.start === open + 1 && text.slice(entry.start, entry.end).includes('\n');
  const next = cutMember(text, open, name);
  return !theirs && /^\{\s*\}/.test(next.slice(open))
    ? cutMember(next, blank(next).indexOf('{'), key)
    : next;
}
