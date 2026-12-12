import { describe, expect, it } from 'vitest';
import { parseWorksWith } from '../../website/src/content/readme-parse.mjs';

const readme = (indent: string) =>
  `# hippo\n\n\`\`\`\nWorks with:    Claude Code, Codex,\n${indent}Kiro\nStorage:       SQLite\n\`\`\`\n`;

describe('README "Works with:" hosts', () => {
  it.each([
    ['aligned', '               '],
    ['tab', '\t'],
    ['one space', ' '],
  ])('keeps a host wrapped onto a %s-indented line', (_, indent) => {
    expect(parseWorksWith(readme(indent)).map((host) => host.name)).toEqual(['Claude Code', 'Codex', 'Kiro']);
  });

  it('refuses a list that an unindented line cuts short', () => {
    expect(() => parseWorksWith(readme(''))).toThrow(/empty entry/);
  });
});
