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

export function commandLine(at: number, command: string, cwd: string) {
  const use = { type: 'tool_use', name: 'Bash', input: { command } };
  return { type: 'assistant', timestamp: clock(at), cwd, message: { content: [use] } };
}

function resultLine(at: number, result: Line): Line {
  return userLine(at, [{ type: 'tool_result', content: 'ok' }], { toolUseResult: result });
}

export function createResult(at: number, filePath: string, content: string): Line {
  return resultLine(at, { type: 'create', filePath, content, originalFile: null, structuredPatch: [] });
}

/** An Edit tool result: `before` is the whole file, `from` the line that `to` replaces. */
export function editResult(at: number, filePath: string, before: string, from: string, to: string): Line {
  const structuredPatch = [{ lines: [`-${from}`, `+${to}`] }];
  return resultLine(at, { filePath, originalFile: before, oldString: from, newString: to, structuredPatch });
}

export function writeTranscript(file: string, lines: readonly Line[]): string {
  writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  return file;
}
