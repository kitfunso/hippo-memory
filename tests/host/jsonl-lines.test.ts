import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { jsonlLines } from '../../src/host/jsonl-lines.js';
import { readApiCalls } from '../../src/infra/transcript-calls.js';
import { makeRoot } from '../_helpers/make-root.js';

async function linesOf(text: string): Promise<string[]> {
  const file = path.join(makeRoot('jsonl-lines', { init: false }), 'lines.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const lines: string[] = [];
  for await (const line of jsonlLines(file)) lines.push(line);
  return lines;
}

describe('jsonlLines', () => {
  it('ends a line only at a newline, as a JSONL writer does, so U+2028, U+2029 and a lone CR stay in it', async () => {
    expect(await linesOf('{"a":"x y"}\n{"b":" "}\r\nc\rd\nlast')).toEqual([
      '{"a":"x y"}',
      '{"b":" "}\r',
      'c\rd',
      'last',
    ]);
    expect(await linesOf('')).toEqual([]);
    expect(await linesOf('\n\n')).toEqual(['', '']);
  });

  it('keeps a character whose bytes span two reads, and a line longer than one read', async () => {
    const long = `${'a'.repeat(65_535)}é${'b'.repeat(200_000)}`;
    expect(await linesOf(`${long}\nnext\n`)).toEqual([long, 'next']);
  });

  it('rejects for a file that is not there', async () => {
    const iterate = async () => {
      for await (const _ of jsonlLines(path.join(makeRoot('jsonl-missing', { init: false }), 'none.jsonl'))) break;
    };
    await expect(iterate()).rejects.toThrow(/ENOENT/);
  });
});

describe('readApiCalls', () => {
  it('reads a call whose line holds a U+2028 in its text as one call', async () => {
    const dir = makeRoot('api-calls-u2028', { init: false });
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 's1.jsonl');
    const call = {
      type: 'assistant',
      timestamp: '2026-10-01T00:00:00.000Z',
      message: { id: 'msg_1', model: 'claude', usage: { input_tokens: 1 }, content: [{ type: 'text', text: 'a b' }] },
    };
    fs.writeFileSync(file, `${JSON.stringify(call)}\n`);
    expect(await readApiCalls(file)).toEqual({
      calls: [{ at: Date.parse(call.timestamp), compactions: 0 }],
      malformed: 0,
    });
  });
});
