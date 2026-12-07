import { describe, expect, it } from 'vitest';
import { docFiles, docRowsIn } from '../../scripts/invariants/doc.mjs';

const FENCE = '`'.repeat(3);
const LONG_FENCE = '`'.repeat(4);

const textsOf = (text: string): string[] => docRowsIn('fixture.md', text).map((row: { text: string }) => row.text);

describe('the doc lister lists every always or never sentence outside code', () => {
  it('reads the root markdown files as well as docs/', () => {
    const files: string[] = docFiles();
    expect(files).toEqual(expect.arrayContaining(['README.md', 'AGENTS.md']));
    expect(files.some((file) => file.startsWith('docs/'))).toBe(true);
  });

  it('skips a fence until a closing fence of the same char and at least its length', () => {
    const text = [
      'Rows never move.',
      LONG_FENCE,
      FENCE,
      'Inside never counts.',
      '~~~',
      'Still inside, never counted.',
      LONG_FENCE,
      'Outside always counts.',
    ].join('\n');
    expect(textsOf(text)).toEqual(['Rows never move.', 'Outside always counts.']);
  });

  it('reads fences in a file with CRLF line ends', () => {
    const text = ['Outside never moves.', FENCE, 'Inside never counts.', FENCE, 'It always ends.'].join('\r\n');
    expect(textsOf(text)).toEqual(['Outside never moves.', 'It always ends.']);
  });

  it('does not close a fence on a line that carries an info string', () => {
    const text = ['~~~ts', 'never here', '~~~ts', 'never here either', '~~~', 'It always ends.'].join('\n');
    expect(textsOf(text)).toEqual(['It always ends.']);
  });
});
