// Contract: src/domain/llm/marks.ts reads one mark for each key asked for, and guesses none.
import { describe, expect, it } from 'vitest';
import { readMarks } from '../../src/domain/llm/marks.js';

describe('the marks of a small-model reply', () => {
  it.each([
    ['plain lines', '1.1: FITS\n1.2: NO', { '1.1': 'FITS', '1.2': 'NO' }],
    ['bullets, bold and a full stop', '- **1.1**: FITS.\n* `1.2`: NO', { '1.1': 'FITS', '1.2': 'NO' }],
    ['a word before the key', 'Case 1.1: 2, 4\nCase 1.2: none', { '1.1': '2, 4', '1.2': 'none' }],
    ['words around the lines', 'Here are the marks:\n1.1: NO\nDone.', { '1.1': 'NO' }],
    ['a key nobody asked for', '1.1: NO\n7.3: FITS', { '1.1': 'NO' }],
    ['two marks that differ', '1.1: NO\n1.1: FITS\n1.2: NO', { '1.2': 'NO' }],
    ['the same mark twice', '1.1: NO\n1.1: NO', { '1.1': 'NO' }],
    ['an empty reply', '', {}],
  ])('%s', (_name, reply, marks) => {
    expect(Object.fromEntries(readMarks(reply, ['1.1', '1.2']))).toEqual(marks);
  });
});
