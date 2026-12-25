// Writes the lines of a Claude Code transcript that the guard turn reader and the guard check read.
import { writeFileSync } from 'node:fs';
import type { JsonValue } from '../../src/base/util/json.js';

type Line = Record<string, JsonValue>;

const BASE = Date.parse('2026-01-01T10:00:00.000Z');

/** The time `seconds` after the transcript's own zero. */
export const clock = (seconds: number): string => new Date(BASE + seconds * 1000).toISOString();

export function userLine(at: number, content: JsonValue, extra: Line = {}) {
  return { type: 'user', timestamp: clock(at), message: { role: 'user', content }, ...extra };
}

export function replyLine(at: number, text: string) {
  return { type: 'assistant', timestamp: clock(at), message: { content: [{ type: 'text', text }] } };
}

export function commandLine(at: number, command: string, cwd: string, id = `call-${at}`) {
  const use = { type: 'tool_use', id, name: 'Bash', input: { command } };
  return { type: 'assistant', timestamp: clock(at), cwd, message: { content: [use] } };
}

/** The result of a command that did not succeed: refused, or run with a failing exit code. */
export function errorResult(at: number, id: string, content: JsonValue): Line {
  return userLine(at, [{ type: 'tool_result', tool_use_id: id, is_error: true, content }]);
}

function resultLine(at: number, result: Line): Line {
  return userLine(at, [{ type: 'tool_result', content: 'ok' }], { toolUseResult: result });
}

export function createResult(at: number, filePath: string, content: string): Line {
  return resultLine(at, { type: 'create', filePath, content, originalFile: null, structuredPatch: [] });
}

/** Claude Code writes each leading tab of a patch line as two spaces; the other texts keep the tab. */
const patchLine = (mark: '+' | '-', line: string): string =>
  mark + line.replace(/^\t+/gm, (tabs) => '  '.repeat(tabs.length));

/** A file tool's result: the fields it carries, and the lines its patch takes out and puts in. */
export function toolResult(at: number, result: Line, removed: readonly string[], added: readonly string[]): Line {
  const lines = [...removed.map((l) => patchLine('-', l)), ...added.map((l) => patchLine('+', l))];
  return resultLine(at, { ...result, structuredPatch: [{ lines }] });
}

/** An Edit tool result: `before` is the whole file, `from` the line that `to` replaces. */
export function editResult(at: number, filePath: string, before: string | null, from: string, to: string): Line {
  return toolResult(at, { filePath, originalFile: before, oldString: from, newString: to }, [from], [to]);
}

export function writeTranscript(file: string, lines: readonly Line[]): string {
  writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  return file;
}
